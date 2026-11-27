/**
 * AI 伴学模式 A：目标上下文伴学对话 + 离线可用认知卡档案库（CopilotChatView）。
 *
 * 职责：
 * 1. 桌面端均衡双栏布局（左栏宽幅伴学工作台 + 右栏 340~360px 固定稳重「我的认知卡档案库」），窄屏流畅上下堆叠；
 * 2. 左栏：支持绑定任一活跃学习目标或切换通用伴学，顶部展示低 Token 透明上下文徽章与消耗/耗时指标；
 *    空会话提供 3 个高价值自学者引导卡片；消息区轻量安全渲染段落/列表/代码并提供单条复制；
 *    失败时绝不丢失提问文案，内联提供重试/回填/去配置模型；每次调用无论成败立即刷新左下角健康灯；
 * 3. 右栏：100% 离线可用，随左侧目标自动筛选（最多 30 条）并支持全部/已验收/待补验筛选；
 *    直接复用 T2.4 的 `ReflectionCard` 与 `FeynmanCheckPanel`（「随手记一条」），所有改动实时联动首页日历。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookMarked,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Copy,
  Download,
  Eraser,
  Lightbulb,
  Loader2,
  Package,
  PenLine,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Target,
  Terminal,
  Unlink,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { FeynmanCheckPanel } from '@/components/reflection/FeynmanCheckPanel';
import { ReflectionCard } from '@/components/reflection/ReflectionCard';
import { formatLatencyHint } from '@/components/reflection/reflectionUtils';
import {
  GoalSkillDrawer,
  type GoalSkillDrawerView,
} from '@/components/skills/GoalSkillDrawer';
import type { SkillImportChannel } from '@/components/skills/SkillImportPanel';
import { SkillPreviewConfirmCard } from '@/components/skills/SkillPreviewConfirmCard';
import {
  applySlashCommandToDraft,
  collectActiveSkillCommands,
  detectChatSkillInstallCommand,
  filterSkillCommands,
  formatSkillReferenceName,
  getSkillSourceLabel,
  parseLeadingSlashQuery,
  skillPreviewToDraft,
  type SkillDraftData,
} from '@/components/skills/skillUtils';
import {
  copyTextToClipboard,
  createMessageId,
  formatNowHHMM,
  parseCopilotBlocks,
  tokenizeInlineSpans,
  type CopilotChatMessage,
} from '@/components/copilot/copilotUtils';
import {
  SKILL_ACTIVE_LIMIT,
  type AiChatMessageIn,
  type GoalOut,
  type GoalSkillOut,
  type ReflectionOut,
  type SkillOut,
} from '@/types/api';
import '@/components/copilot/copilot.css';
import '@/components/skills/skills.css';

export interface CopilotChatViewProps {
  /** 当前活跃学习目标列表（来自父页统一加载） */
  activeGoals: GoalOut[];
  /** 目标列表是否加载中 */
  goalsLoading: boolean;
  /** 顶部是否展示了离线引导横幅（用于桌面端精确计算双栏高度） */
  hasOfflineBanner: boolean;
  /** 重新拉取活跃目标列表（处理 404 目标已删等边界） */
  onReloadGoals: () => void;
  /** 认知卡发生新增、补验、编辑或删除后通知父页与首页日历同步 */
  onReflectionMutated: () => void;
}

type ArchiveFilter = 'all' | 'verified' | 'unverified';

interface FailedTurnState {
  userMessageId: string;
  text: string;
  goalId: number | null;
  status: number;
  detail: string;
  historyBefore: AiChatMessageIn[];
}

const MAX_MESSAGE_LENGTH = 4000;
const ARCHIVE_LIMIT = 30;
const QUICK_COMMANDS_COLLAPSED_LIMIT = 6;

/** 空会话 3 个高价值引导卡片（拒绝废话模板，直击理解卡点、主动检验与微行动起步）。 */
const STARTER_PROMPTS = [
  {
    id: 'metaphor',
    tag: '直觉破冰',
    prompt: '用生活化比喻讲透当前阶段最容易卡壳的核心概念',
    icon: Lightbulb,
  },
  {
    id: 'quiz',
    tag: '主动检验',
    prompt: '结合我最近的认知卡，出 2 道容易混淆的实战检验题',
    icon: Brain,
  },
  {
    id: 'micro-step',
    tag: '25 分钟起步',
    prompt: '我今天只有 25 分钟，帮我定一个最小可落地切入点',
    icon: Compass,
  },
] as const;

/** 轻量安全行内文本渲染（仅处理行内代码与加粗，零 HTML 注入风险）。 */
function InlineRichText({ text }: { text: string }) {
  const spans = tokenizeInlineSpans(text);
  return (
    <>
      {spans.map((span, idx) => {
        if (span.type === 'code') {
          return (
            <code key={idx} className="copilot-inline-code">
              {span.text}
            </code>
          );
        }
        if (span.type === 'bold') {
          return (
            <strong key={idx} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {span.text}
            </strong>
          );
        }
        return <span key={idx}>{span.text}</span>;
      })}
    </>
  );
}

/** 轻量安全多块内容渲染器（清晰保留段落换行、标题、列表、引用与代码块可读性）。 */
function FormattedReplyBody({ content }: { content: string }) {
  const blocks = useMemo(() => parseCopilotBlocks(content), [content]);

  if (blocks.length === 0) {
    return (
      <p className="m-0 whitespace-pre-wrap break-words text-[length:var(--font-size-sm)] leading-relaxed">
        {content}
      </p>
    );
  }

  return (
    <div className="space-y-2.5 text-[length:var(--font-size-sm)] leading-[1.68]">
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          return (
            <div
              key={index}
              className="pt-1 font-semibold tracking-tight"
              style={{
                color: 'var(--text-primary)',
                fontSize: block.level <= 2 ? 'var(--font-size-base)' : 'var(--font-size-sm)',
              }}
            >
              <InlineRichText text={block.text} />
            </div>
          );
        }

        if (block.type === 'code') {
          return (
            <div key={index} className="space-y-1">
              {block.lang && (
                <div
                  className="text-[11px] font-medium uppercase tracking-wide"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {block.lang}
                </div>
              )}
              <pre className="copilot-code-block m-0">
                <code>{block.content}</code>
              </pre>
            </div>
          );
        }

        if (block.type === 'quote') {
          return (
            <blockquote
              key={index}
              className="m-0 space-y-1 py-1 pl-3"
              style={{
                borderLeft: '3px solid var(--accent-border)',
                color: 'var(--text-secondary)',
              }}
            >
              {block.lines.map((line, lIdx) => (
                <p key={lIdx} className="m-0 break-words">
                  <InlineRichText text={line} />
                </p>
              ))}
            </blockquote>
          );
        }

        if (block.type === 'ul') {
          return (
            <ul key={index} className="m-0 space-y-1.5 pl-4" style={{ listStyleType: 'disc' }}>
              {block.items.map((item, iIdx) => (
                <li key={iIdx} className="break-words pl-0.5">
                  <InlineRichText text={item} />
                </li>
              ))}
            </ul>
          );
        }

        if (block.type === 'ol') {
          return (
            <ol key={index} className="m-0 space-y-1.5 pl-5" style={{ listStyleType: 'decimal' }}>
              {block.items.map((item, iIdx) => (
                <li key={iIdx} className="break-words pl-0.5">
                  <InlineRichText text={item} />
                </li>
              ))}
            </ol>
          );
        }

        return (
          <p key={index} className="m-0 break-words">
            {block.lines.map((line, lIdx) => (
              <span key={lIdx}>
                {lIdx > 0 && <br />}
                <InlineRichText text={line} />
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

export function CopilotChatView({
  activeGoals,
  goalsLoading,
  hasOfflineBanner,
  onReloadGoals,
  onReflectionMutated,
}: CopilotChatViewProps) {
  const { llmHealth, openSettings, refreshLlmHealth, showToast } = useApp();

  // ---------------- 左栏：上下文伴学状态 ----------------
  const [selectedGoalId, setSelectedGoalId] = useState<number | null>(null);
  const [messages, setMessages] = useState<CopilotChatMessage[]>([]);
  const [draft, setDraft] = useState<string>('');
  const [sending, setSending] = useState<boolean>(false);
  const [contextUsedFromServer, setContextUsedFromServer] = useState<string | null>(null);
  const [lastMetrics, setLastMetrics] = useState<{
    totalTokens: number;
    latencyMs: number;
  } | null>(null);
  const [contextSwitchNotice, setContextSwitchNotice] = useState<string | null>(null);
  const [failedTurn, setFailedTurn] = useState<FailedTurnState | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);

  // ---------------- 目标专属 Skill（专 Skill 专办）与对话窗快捷直装状态 ----------------
  const [goalSkills, setGoalSkills] = useState<GoalSkillOut[]>([]);
  const [goalSkillsLoading, setGoalSkillsLoading] = useState<boolean>(false);
  const [skillDrawerOpen, setSkillDrawerOpen] = useState<boolean>(false);
  const [skillDrawerView, setSkillDrawerView] = useState<GoalSkillDrawerView>('manage');
  const [skillDrawerChannel, setSkillDrawerChannel] = useState<SkillImportChannel>('upload');
  const [inspectingSkillId, setInspectingSkillId] = useState<number | null>(null);
  const [unbindingSkillId, setUnbindingSkillId] = useState<number | null>(null);

  const [quickFetchingSkill, setQuickFetchingSkill] = useState<boolean>(false);
  const [quickFetchError, setQuickFetchError] = useState<{
    commandOrUrl: string;
    detail: string;
  } | null>(null);
  const [quickInstallDraft, setQuickInstallDraft] = useState<SkillDraftData | null>(null);

  // ---------------- V2.1 Skill 斜杠命令联想与快捷模式条状态 ----------------
  const [showAllQuickCommands, setShowAllQuickCommands] = useState<boolean>(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState<number>(0);
  const [slashDismissed, setSlashDismissed] = useState<boolean>(false);
  const slashListRef = useRef<HTMLDivElement | null>(null);

  // ---------------- 右栏：离线认知卡档案库状态 ----------------
  const [reflections, setReflections] = useState<ReflectionOut[]>([]);
  const [reflectionsLoading, setReflectionsLoading] = useState<boolean>(true);
  const [reflectionsError, setReflectionsError] = useState<string | null>(null);
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('all');
  const [composerOpen, setComposerOpen] = useState<boolean>(false);

  // 稳定引用与竞态保护
  const mountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<boolean>(false);
  const reflectionsReqSeqRef = useRef<number>(0);
  const goalSkillsReqSeqRef = useRef<number>(0);
  const selectedGoalIdRef = useRef<number | null>(selectedGoalId);
  selectedGoalIdRef.current = selectedGoalId;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // 若选中的目标被外部删除或归档，安全回退为通用伴学
  useEffect(() => {
    if (
      !goalsLoading &&
      selectedGoalId !== null &&
      !activeGoals.some((goal) => goal.id === selectedGoalId)
    ) {
      setSelectedGoalId(null);
      setContextUsedFromServer(null);
    }
  }, [activeGoals, goalsLoading, selectedGoalId]);

  const selectedGoal = useMemo(
    () =>
      selectedGoalId !== null
        ? activeGoals.find((goal) => goal.id === selectedGoalId) ?? null
        : null,
    [activeGoals, selectedGoalId],
  );

  // ---------------- 拉取右侧认知卡档案库（100% 离线可用） ----------------
  const fetchReflections = useCallback(async (goalId: number | null) => {
    const seq = ++reflectionsReqSeqRef.current;
    setReflectionsLoading(true);
    setReflectionsError(null);

    try {
      const list = await api.getReflections({
        ...(goalId !== null ? { goalId } : {}),
        limit: ARCHIVE_LIMIT,
      });
      if (!mountedRef.current || seq !== reflectionsReqSeqRef.current) return;
      setReflections(list);
    } catch (error) {
      if (!mountedRef.current || seq !== reflectionsReqSeqRef.current) return;
      setReflectionsError(
        getFriendlyErrorMessage(error, '加载认知卡档案库失败，请确认本地学习服务已运行'),
      );
    } finally {
      if (mountedRef.current && seq === reflectionsReqSeqRef.current) {
        setReflectionsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchReflections(selectedGoalId);
  }, [fetchReflections, selectedGoalId]);

  // ---------------- 拉取当前目标已激活专属 Skill（切目标瞬间无缝换装 / 卸载） ----------------
  const fetchGoalSkills = useCallback(async (goalId: number | null) => {
    const seq = ++goalSkillsReqSeqRef.current;
    setInspectingSkillId(null);

    if (goalId === null) {
      setGoalSkills([]);
      setGoalSkillsLoading(false);
      return;
    }

    // 切换目标瞬间清空旧目标胶囊，杜绝视觉残留串味
    setGoalSkills([]);
    setGoalSkillsLoading(true);
    try {
      const bindings = await api.getGoalSkills(goalId);
      if (!mountedRef.current || seq !== goalSkillsReqSeqRef.current) return;
      setGoalSkills(bindings);
    } catch {
      if (!mountedRef.current || seq !== goalSkillsReqSeqRef.current) return;
      setGoalSkills([]);
    } finally {
      if (mountedRef.current && seq === goalSkillsReqSeqRef.current) {
        setGoalSkillsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchGoalSkills(selectedGoalId);
  }, [fetchGoalSkills, selectedGoalId]);

  const activeGoalSkills = useMemo(
    () => goalSkills.filter((item) => item.enabled).slice(0, SKILL_ACTIVE_LIMIT),
    [goalSkills],
  );

  const activeSkillCommands = useMemo(
    () => collectActiveSkillCommands(goalSkills),
    [goalSkills],
  );

  const hasMultipleCommandSkills = useMemo(() => {
    const ids = new Set(activeSkillCommands.map((item) => item.skillId));
    return ids.size > 1;
  }, [activeSkillCommands]);

  const leadingSlashQuery = useMemo(() => parseLeadingSlashQuery(draft), [draft]);

  const matchedSlashCommands = useMemo(
    () =>
      leadingSlashQuery !== null
        ? filterSkillCommands(activeSkillCommands, leadingSlashQuery)
        : [],
    [activeSkillCommands, leadingSlashQuery],
  );

  const slashPopoverOpen =
    leadingSlashQuery !== null &&
    !slashDismissed &&
    matchedSlashCommands.length > 0 &&
    !sending &&
    !quickFetchingSkill;

  // 目标切换时收起展开的快捷命令条
  useEffect(() => {
    setShowAllQuickCommands(false);
    setSlashDismissed(false);
    setSlashActiveIdx(0);
  }, [selectedGoalId]);

  // 输入或联想候选变动时复位高亮索引
  useEffect(() => {
    setSlashActiveIdx(0);
  }, [leadingSlashQuery, matchedSlashCommands.length]);

  // 键盘上下移动时将高亮项平稳滚入可视区域
  useEffect(() => {
    if (!slashPopoverOpen || !slashListRef.current) return;
    const activeEl = slashListRef.current.querySelector<HTMLElement>(
      `[data-slash-idx="${slashActiveIdx}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [slashActiveIdx, slashPopoverOpen]);

  const handlePickSlashCommand = useCallback((commandName: string) => {
    setDraft((prev) => applySlashCommandToDraft(prev, commandName));
    setSlashDismissed(false);
    setSlashActiveIdx(0);
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }, 0);
  }, []);

  const inspectingSkill = useMemo(
    () =>
      inspectingSkillId !== null
        ? activeGoalSkills.find((item) => item.skill_id === inspectingSkillId)?.skill ?? null
        : null,
    [activeGoalSkills, inspectingSkillId],
  );

  const detectedSkillCmd = useMemo(() => detectChatSkillInstallCommand(draft), [draft]);

  const openSkillDrawer = useCallback(
    (view: GoalSkillDrawerView = 'manage', channel: SkillImportChannel = 'upload') => {
      setInspectingSkillId(null);
      setSkillDrawerView(view);
      setSkillDrawerChannel(channel);
      setSkillDrawerOpen(true);
    },
    [],
  );

  const handleQuickUnbindSkill = async (skill: SkillOut) => {
    if (!selectedGoal || unbindingSkillId !== null) return;
    setUnbindingSkillId(skill.id);
    try {
      await api.unbindGoalSkill(selectedGoal.id, skill.id);
      if (!mountedRef.current) return;
      setInspectingSkillId(null);
      setContextUsedFromServer(null);
      showToast(`已从目标《${selectedGoal.title}》解绑「${skill.name}」`, 'info');
      void fetchGoalSkills(selectedGoal.id);
    } catch (error) {
      if (!mountedRef.current) return;
      showToast(getFriendlyErrorMessage(error, '解绑 Skill 失败，请稍后重试'), 'error');
    } finally {
      if (mountedRef.current) {
        setUnbindingSkillId(null);
      }
    }
  };

  /** 对话框快捷安装：识别 Git 命令 / GitHub 链接或 /install 后纯文本拉取，零大模型 Token 消耗且离线大模型可用。 */
  const executeQuickGitSkillFetch = useCallback(async (commandOrUrl: string) => {
    if (quickFetchingSkill) return;
    setQuickFetchingSkill(true);
    setQuickFetchError(null);

    try {
      const preview = await api.fetchGitSkill({ command_or_url: commandOrUrl });
      if (!mountedRef.current) return;
      setDraft('');
      setQuickInstallDraft(skillPreviewToDraft(preview));
    } catch (error) {
      if (!mountedRef.current) return;
      setQuickFetchError({
        commandOrUrl,
        detail: getFriendlyErrorMessage(
          error,
          '拉取该 Skill 文档失败，请检查链接是否公开可访问，或改用本地上传导入',
        ),
      });
    } finally {
      if (mountedRef.current) {
        setQuickFetchingSkill(false);
      }
    }
  }, [quickFetchingSkill]);

  /** 对话框安全预览确认卡保存成功后的即时点亮闭环。 */
  const handleQuickInstallSaved = useCallback(
    (created: SkillOut, boundGoalId: number | null) => {
      setQuickInstallDraft(null);
      setQuickFetchError(null);
      setContextUsedFromServer(null);

      if (boundGoalId !== null) {
        const boundGoal = activeGoals.find((g) => g.id === boundGoalId);
        const goalName = boundGoal?.title ?? '所选目标';
        showToast(`已安装 Skill「${created.name}」并立即生效于目标《${goalName}》`, 'success');

        if (selectedGoalIdRef.current === boundGoalId) {
          void fetchGoalSkills(boundGoalId);
        } else if (selectedGoalIdRef.current === null && messages.length === 0) {
          // 通用模式空会话下若指定绑定了某目标，自动切到该目标立即点亮顶部 Skill 徽章
          setSelectedGoalId(boundGoalId);
        }
      } else {
        showToast(`已将 Skill「${created.name}」保存到本地技能库`, 'success');
      }
    },
    [activeGoals, fetchGoalSkills, messages.length, showToast],
  );

  /** 对话框多 Skill 仓库批量安装完成后的联动反馈。 */
  const handleQuickBatchInstallSaved = useCallback(
    (createdList: SkillOut[], boundCount: number, boundGoalId: number | null) => {
      setQuickInstallDraft(null);
      setQuickFetchError(null);
      setContextUsedFromServer(null);
      const total = createdList.length;

      if (boundCount > 0 && boundGoalId !== null) {
        const boundGoal = activeGoals.find((g) => g.id === boundGoalId);
        const goalName = boundGoal?.title ?? '所选目标';
        const remainder = total - boundCount;
        if (remainder > 0) {
          showToast(
            `已批量安装 ${total} 个技能包（前 ${boundCount} 个已绑定至目标《${goalName}》，其余 ${remainder} 个已存入本地技能库）`,
            'success',
          );
        } else {
          showToast(`已批量安装 ${total} 个技能包并绑定至目标《${goalName}》`, 'success');
        }

        if (selectedGoalIdRef.current === boundGoalId) {
          void fetchGoalSkills(boundGoalId);
        } else if (selectedGoalIdRef.current === null && messages.length === 0) {
          setSelectedGoalId(boundGoalId);
        }
      } else {
        showToast(`已批量保存 ${total} 个技能包到本地技能库`, 'success');
      }
    },
    [activeGoals, fetchGoalSkills, messages.length, showToast],
  );

  // 自动滚动至最新对话
  useEffect(() => {
    if (messages.length === 0 && !sending && !failedTurn) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending, failedTurn]);

  // 输入框随内容自适应高度
  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, []);

  useEffect(() => {
    adjustTextareaHeight();
  }, [draft, adjustTextareaHeight]);

  // ---------------- 认知卡筛选与变更联动 ----------------
  const archiveStats = useMemo(() => {
    let verified = 0;
    let unverified = 0;
    for (const item of reflections) {
      if (item.mastery_level > 0) {
        verified += 1;
      } else {
        unverified += 1;
      }
    }
    return {
      all: reflections.length,
      verified,
      unverified,
    };
  }, [reflections]);

  const filteredReflections = useMemo(() => {
    if (archiveFilter === 'verified') {
      return reflections.filter((item) => item.mastery_level > 0);
    }
    if (archiveFilter === 'unverified') {
      return reflections.filter((item) => item.mastery_level === 0);
    }
    return reflections;
  }, [archiveFilter, reflections]);

  const handleUpsertReflection = useCallback((saved: ReflectionOut) => {
    setReflections((prev) => {
      const exists = prev.some((item) => item.id === saved.id);
      if (exists) {
        return prev.map((item) => (item.id === saved.id ? saved : item));
      }
      const currentGoalId = selectedGoalIdRef.current;
      if (currentGoalId !== null && saved.goal_id !== currentGoalId) {
        return prev;
      }
      return [saved, ...prev].slice(0, ARCHIVE_LIMIT);
    });
  }, []);

  const handleCardUpdated = useCallback(
    (updated: ReflectionOut) => {
      handleUpsertReflection(updated);
      onReflectionMutated();
    },
    [handleUpsertReflection, onReflectionMutated],
  );

  const handleCardDeleted = useCallback(
    (deletedId: number) => {
      setReflections((prev) => prev.filter((item) => item.id !== deletedId));
      onReflectionMutated();
    },
    [onReflectionMutated],
  );

  // ---------------- 目标上下文切换与清空 ----------------
  const handleSelectGoal = (rawValue: string) => {
    const nextGoalId = rawValue ? Number(rawValue) : null;
    if (nextGoalId === selectedGoalId) return;

    setSelectedGoalId(nextGoalId);
    setContextUsedFromServer(null);
    setFailedTurn(null);

    if (messages.length > 0) {
      const nextGoal =
        nextGoalId !== null ? activeGoals.find((g) => g.id === nextGoalId) ?? null : null;
      const label = nextGoal ? `目标「${nextGoal.title}」` : '通用伴学（不绑定特定目标）';
      setContextSwitchNotice(`已切换上下文至${label}，后续提问将按新绑定上下文回答`);
    } else {
      setContextSwitchNotice(null);
    }
  };

  const handleClearConversation = () => {
    if (sending) return;
    setMessages([]);
    setFailedTurn(null);
    setContextUsedFromServer(null);
    setLastMetrics(null);
    setContextSwitchNotice(null);
  };

  // ---------------- 核心提问发送与失败重试 ----------------
  const executeChatRequest = useCallback(
    async (options: {
      text: string;
      goalId: number | null;
      retryUserMessageId?: string;
      overrideHistory?: AiChatMessageIn[];
    }) => {
      if (inFlightRef.current) return;
      const trimmed = options.text.trim();
      if (!trimmed) return;

      if (trimmed.length > MAX_MESSAGE_LENGTH) {
        showToast(`单轮提问最多 ${MAX_MESSAGE_LENGTH} 字，请精简后再发送`, 'warning');
        return;
      }

      inFlightRef.current = true;
      setSending(true);
      setFailedTurn(null);
      setContextSwitchNotice(null);

      let userMessageId = options.retryUserMessageId;
      let historyPayload: AiChatMessageIn[];

      if (userMessageId && options.overrideHistory) {
        historyPayload = options.overrideHistory;
        setMessages((prev) =>
          prev.map((msg) => (msg.id === userMessageId ? { ...msg, failed: false } : msg)),
        );
      } else {
        historyPayload = messages
          .filter((msg) => !msg.failed)
          .map((msg) => ({ role: msg.role, content: msg.content }));

        userMessageId = createMessageId('u');
        const newUserMsg: CopilotChatMessage = {
          id: userMessageId,
          role: 'user',
          content: trimmed,
          createdAt: formatNowHHMM(),
        };
        setMessages((prev) => [...prev, newUserMsg]);
        setDraft('');
      }

      try {
        const res = await api.aiChat({
          message: trimmed,
          goal_id: options.goalId,
          history: historyPayload,
        });

        if (!mountedRef.current) return;

        const assistantMsg: CopilotChatMessage = {
          id: createMessageId('a'),
          role: 'assistant',
          content: res.reply,
          createdAt: formatNowHHMM(),
          totalTokens: res.total_tokens,
          latencyMs: res.latency_ms,
          contextUsed: res.context_used,
          activeCommand: res.active_command || undefined,
          skillReferencesUsed:
            res.skill_references_used && res.skill_references_used.length > 0
              ? res.skill_references_used
              : undefined,
        };

        setMessages((prev) => [...prev, assistantMsg]);
        if (selectedGoalIdRef.current === options.goalId) {
          setContextUsedFromServer(res.context_used);
        }
        setLastMetrics({
          totalTokens: res.total_tokens,
          latencyMs: res.latency_ms,
        });
      } catch (error) {
        if (!mountedRef.current) return;

        const status = error instanceof ApiError ? error.status : 0;
        const detail = getFriendlyErrorMessage(
          error,
          '伴学答疑请求暂时未能完成，你的提问已保留，可稍后重试',
        );

        setMessages((prev) =>
          prev.map((msg) => (msg.id === userMessageId ? { ...msg, failed: true } : msg)),
        );
        setFailedTurn({
          userMessageId,
          text: trimmed,
          goalId: options.goalId,
          status,
          detail,
          historyBefore: historyPayload,
        });

        if (status === 404) {
          onReloadGoals();
        }
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
        // 无论成败立即联动刷新左下角四态健康灯
        void refreshLlmHealth();
      }
    },
    [messages, onReloadGoals, refreshLlmHealth, showToast],
  );

  const handleSubmitDraft = () => {
    if (sending || quickFetchingSkill || !draft.trim()) return;

    // 优先拦截对话窗 Skill 安装指令（/install、/skill、Git 命令或 GitHub 链接），零 Token 且无需大模型配置
    const detected = detectChatSkillInstallCommand(draft);
    if (detected) {
      void executeQuickGitSkillFetch(detected.commandOrUrl);
      return;
    }

    void executeChatRequest({
      text: draft,
      goalId: selectedGoalId,
    });
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;

    if (slashPopoverOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashActiveIdx((prev) => (prev + 1) % matchedSlashCommands.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashActiveIdx(
          (prev) => (prev - 1 + matchedSlashCommands.length) % matchedSlashCommands.length,
        );
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        const picked =
          matchedSlashCommands[Math.min(slashActiveIdx, matchedSlashCommands.length - 1)];
        if (picked) {
          handlePickSlashCommand(picked.name);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSubmitDraft();
    }
  };

  const handleStarterClick = (promptText: string) => {
    if (sending) return;
    if (llmHealth?.status === 'off') {
      // 离线未配置模型时先填入输入框方便查看与编辑，同时温和提示可配置模型
      setDraft(promptText);
      textareaRef.current?.focus();
      showToast('已填入提问；配置大模型后按 Enter 即可获得上下文答疑', 'info');
      return;
    }
    void executeChatRequest({
      text: promptText,
      goalId: selectedGoalId,
    });
  };

  const handleRetryFailed = () => {
    if (!failedTurn || sending) return;
    void executeChatRequest({
      text: failedTurn.text,
      goalId: failedTurn.status === 404 ? null : selectedGoalId,
      retryUserMessageId: failedTurn.userMessageId,
      overrideHistory: failedTurn.historyBefore,
    });
  };

  const handleRestoreFailedToInput = () => {
    if (!failedTurn) return;
    setDraft(failedTurn.text);
    textareaRef.current?.focus();
  };

  const handleCopyReply = async (msgId: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) {
      showToast('当前环境暂不支持自动复制，请手动划选文本复制', 'warning');
      return;
    }
    setCopiedMessageId(msgId);
    showToast('已复制 AI 回复内容', 'success');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopiedMessageId(null);
      }
    }, 1800);
  };

  // ---------------- 顶部低 Token 透明上下文文案 ----------------
  const contextPreviewText = useMemo(() => {
    if (contextUsedFromServer) {
      return contextUsedFromServer;
    }
    if (selectedGoal) {
      const stageSuffix = selectedGoal.current_stage ? `（${selectedGoal.current_stage}）` : '';
      const skillSuffix =
        activeGoalSkills.length > 0
          ? ` · 已启用 Skill：${activeGoalSkills.map((item) => item.skill.name).join('、')}`
          : '';
      return `已绑定「${selectedGoal.title}」${stageSuffix}${skillSuffix} · 自动精简注入最近 3 条认知卡与 3 轮对话`;
    }
    return '通用伴学模式 · 不绑定特定目标，自动精简注入最近 3 轮对话，控费高效';
  }, [activeGoalSkills, contextUsedFromServer, selectedGoal]);

  const showConfigBtnOnError =
    failedTurn !== null &&
    (failedTurn.status === 400 ||
      failedTurn.status === 502 ||
      llmHealth?.status === 'off');

  return (
    <div
      className={`flex flex-col lg:flex-row lg:items-stretch ${
        hasOfflineBanner ? 'copilot-workbench-grid-with-banner' : 'copilot-workbench-grid'
      }`}
      style={{ gap: 'var(--space-gap)' }}
    >
      {/* ==================== 左栏：目标上下文伴学对话工作台 ==================== */}
      <section
        aria-label="目标上下文伴学对话工作台"
        className="surface-card flex min-h-[500px] min-w-0 flex-1 flex-col overflow-hidden lg:min-h-0"
      >
        {/* 顶部上下文控制栏 */}
        <div
          data-tour="copilot-goal-bar"
          className="shrink-0 space-y-2.5 px-4 py-3.5"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'color-mix(in srgb, var(--bg-surface-subtle) 45%, var(--bg-surface))',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            {/* 目标绑定选择器 */}
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: selectedGoal ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                  color: selectedGoal ? 'var(--accent)' : 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <Target className="h-3.5 w-3.5" strokeWidth={2} />
              </span>

              <label htmlFor="copilot-goal-select" className="sr-only">
                选择伴学绑定目标
              </label>
              <div className="relative flex min-w-0 flex-1 items-center sm:max-w-[340px]">
                {selectedGoal && (
                  <span
                    className="pointer-events-none absolute left-2.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: selectedGoal.color || 'var(--accent)' }}
                    aria-hidden="true"
                  />
                )}
                <select
                  id="copilot-goal-select"
                  value={selectedGoalId !== null ? String(selectedGoalId) : ''}
                  onChange={(e) => handleSelectGoal(e.target.value)}
                  disabled={sending || goalsLoading}
                  className="copilot-focus-ring w-full cursor-pointer truncate py-1.5 pr-7 text-[length:var(--font-size-sm)] font-medium disabled:cursor-not-allowed disabled:opacity-60"
                  style={{
                    paddingLeft: selectedGoal ? '22px' : '10px',
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <option value="">通用伴学（不绑定特定目标）</option>
                  {activeGoals.map((goal) => (
                    <option key={goal.id} value={String(goal.id)}>
                      {goal.title}
                      {goal.current_stage ? ` · ${goal.current_stage}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 右侧清空对话轻按钮（有消息时可见） */}
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleClearConversation}
                disabled={sending}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface)',
                }}
              >
                <Eraser className="h-3.5 w-3.5" strokeWidth={1.9} />
                <span>清空对话</span>
              </button>
            )}
          </div>

          {/* 专 Skill 专办：可视化目标专属 Skill 状态与即时换装条 */}
          <div className="copilot-skill-strip flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <span
                className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Puzzle
                  className="h-3.5 w-3.5"
                  style={{
                    color:
                      selectedGoal && activeGoalSkills.length > 0
                        ? 'var(--accent)'
                        : 'var(--text-muted)',
                  }}
                  strokeWidth={2}
                />
                <span>专属 Skill</span>
              </span>

              {selectedGoal ? (
                goalSkillsLoading ? (
                  <span
                    className="inline-flex items-center gap-1 text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>切换中…</span>
                  </span>
                ) : activeGoalSkills.length > 0 ? (
                  <>
                    {activeGoalSkills.map(({ skill }) => {
                      const active = inspectingSkillId === skill.id;
                      return (
                        <button
                          key={skill.id}
                          type="button"
                          onClick={() =>
                            setInspectingSkillId((prev) =>
                              prev === skill.id ? null : skill.id,
                            )
                          }
                          title={`点击查看「${skill.name}」指令摘要或一键解绑`}
                          className="copilot-skill-pill inline-flex max-w-[200px] cursor-pointer items-center gap-1.5 px-2.5 py-0.5 text-[11.5px] font-semibold"
                          style={
                            active
                              ? {
                                  boxShadow: '0 0 0 2px var(--accent-ring)',
                                }
                              : undefined
                          }
                        >
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: 'var(--status-on)' }}
                            aria-hidden="true"
                          />
                          <span className="truncate">{skill.name}</span>
                        </button>
                      );
                    })}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => openSkillDrawer('import')}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px dashed var(--border-default)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Plus className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2.2} />
                    <span>未绑定专属 Skill · 去装一个</span>
                  </button>
                )
              ) : (
                <span
                  className="text-[11.5px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  通用模式不使用目标专属 Skill
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => openSkillDrawer('manage')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-xs)',
                color: selectedGoal ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <SlidersHorizontal className="h-3 w-3" strokeWidth={2} />
              <span>
                {selectedGoal
                  ? `管理 Skill (${activeGoalSkills.length}/${SKILL_ACTIVE_LIMIT})`
                  : '管理本地技能库'}
              </span>
            </button>
          </div>

          {/* 点击顶部 Skill 胶囊展开的轻量摘要与一键解绑条 */}
          {selectedGoal && inspectingSkill && (
            <div
              className="copilot-reveal space-y-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--accent-border)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {inspectingSkill.name}
                  </span>
                  <span
                    className="rounded-full px-2 py-0.5 text-[10.5px]"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {getSkillSourceLabel(inspectingSkill.source_type)}
                  </span>
                  {inspectingSkill.is_bundle ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      <Package className="h-3 w-3 shrink-0" strokeWidth={2} />
                      <span>
                        完整包 · {inspectingSkill.reference_count} 份参考 ·{' '}
                        {inspectingSkill.command_count} 命令
                      </span>
                    </span>
                  ) : (
                    <span
                      className="font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                      style={{
                        color: inspectingSkill.needs_condense
                          ? 'var(--status-off)'
                          : 'var(--text-muted)',
                      }}
                    >
                      {inspectingSkill.char_count} 字
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={unbindingSkillId === inspectingSkill.id}
                    onClick={() => void handleQuickUnbindSkill(inspectingSkill)}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {unbindingSkillId === inspectingSkill.id ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                    ) : (
                      <Unlink className="h-3 w-3 shrink-0" strokeWidth={2} />
                    )}
                    <span>一键解绑</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openSkillDrawer('manage')}
                    className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color: 'var(--accent)',
                    }}
                  >
                    编辑 / 管理
                  </button>
                  <button
                    type="button"
                    onClick={() => setInspectingSkillId(null)}
                    aria-label="收起 Skill 摘要"
                    className="flex h-6 w-6 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {inspectingSkill.description && (
                <p className="m-0 leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {inspectingSkill.description}
                </p>
              )}

              <p
                className="m-0 line-clamp-3 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                {inspectingSkill.instructions}
              </p>
            </div>
          )}

          {/* 低 Token 透明上下文徽章 + 最近调用指标 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="inline-flex max-w-full items-center gap-1.5 px-2.5 py-1 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: selectedGoal ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                border: `1px solid ${selectedGoal ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                color: selectedGoal ? 'var(--accent)' : 'var(--text-secondary)',
              }}
              title={contextPreviewText}
            >
              <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
              <span className="truncate">{contextPreviewText}</span>
            </div>

            {lastMetrics && (
              <div
                className="inline-flex shrink-0 items-center gap-2.5 text-[11.5px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="inline-flex items-center gap-1">
                  <Zap className="h-3 w-3" strokeWidth={2} />
                  <span>本轮 {lastMetrics.totalTokens} Tokens</span>
                </span>
                {formatLatencyHint(lastMetrics.latencyMs) && (
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" strokeWidth={2} />
                    <span>{formatLatencyHint(lastMetrics.latencyMs)}</span>
                  </span>
                )}
              </div>
            )}
          </div>

          {/* 切换绑定目标时的平滑上下文提示条（可保留或一键清空旧对话） */}
          {contextSwitchNotice && (
            <div
              className="copilot-reveal flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--warm-wood-soft)',
                border: '1px solid color-mix(in srgb, var(--warm-wood) 30%, var(--border-subtle))',
                color: 'var(--text-primary)',
              }}
            >
              <span>{contextSwitchNotice}</span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={handleClearConversation}
                  className="shrink-0 cursor-pointer whitespace-nowrap font-semibold underline underline-offset-2"
                  style={{ color: 'var(--accent)' }}
                >
                  清空旧对话
                </button>
                <button
                  type="button"
                  onClick={() => setContextSwitchNotice(null)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap transition-opacity hover:opacity-80"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>继续保留</span>
                  <X className="h-3 w-3" strokeWidth={2} />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 对话消息流 / 空会话引导区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-[640px] flex-col justify-center py-4">
              <div className="mb-5 space-y-1.5">
                <div
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>{selectedGoal ? `上下文伴学 · ${selectedGoal.title}` : '低耗能目标伴学导师'}</span>
                </div>
                <h2
                  className="m-0 font-semibold tracking-tight"
                  style={{
                    fontSize: 'var(--font-size-title)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {selectedGoal
                    ? `围绕「${selectedGoal.title}」，随时攻克理解卡点`
                    : '把卡壳的概念抛过来，我们一起拆透它'}
                </h2>
                <p
                  className="m-0 text-[length:var(--font-size-sm)] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {selectedGoal
                    ? '提问时会自动携带当前目标阶段与最近 3 条认知卡摘要，不必反复交代背景。'
                    : '可在上方绑定任意活跃学习目标，也可以直接从一个具体疑问或小切入点开始。'}
                </p>
              </div>

              {/* 3 个高价值引导卡片 */}
              <div className="grid grid-cols-1 gap-2.5">
                {STARTER_PROMPTS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleStarterClick(item.prompt)}
                      disabled={sending}
                      className="copilot-starter-card group flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
                      style={{ borderRadius: 'var(--radius-md)' }}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <span
                          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center"
                          style={{
                            borderRadius: 'var(--radius-sm)',
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent)',
                          }}
                        >
                          <Icon className="h-4 w-4" strokeWidth={1.9} />
                        </span>
                        <div className="min-w-0 space-y-0.5">
                          <div
                            className="text-[11px] font-semibold tracking-wide"
                            style={{ color: 'var(--accent)' }}
                          >
                            {item.tag}
                          </div>
                          <div
                            className="text-[length:var(--font-size-sm)] font-medium leading-snug"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {item.prompt}
                          </div>
                        </div>
                      </div>
                      <ArrowUpRight
                        className="h-4 w-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                        style={{ color: 'var(--text-muted)' }}
                        strokeWidth={2}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <div key={msg.id} className="copilot-reveal flex justify-end">
                      <div className="max-w-[85%] space-y-1">
                        <div
                          data-selectable="true"
                          className="whitespace-pre-wrap break-words px-4 py-2.5 text-[length:var(--font-size-sm)] leading-relaxed"
                          style={{
                            borderRadius: 'var(--radius-md)',
                            borderBottomRightRadius: 'var(--radius-xs)',
                            backgroundColor: msg.failed
                              ? 'var(--status-bad-soft)'
                              : 'var(--accent-soft)',
                            border: `1px solid ${
                              msg.failed ? 'var(--status-bad-border)' : 'var(--accent-border)'
                            }`,
                            color: 'var(--text-primary)',
                          }}
                        >
                          {msg.content}
                        </div>
                        <div
                          className="flex items-center justify-end gap-2 px-1 text-[11px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {msg.failed && (
                            <span style={{ color: 'var(--status-bad)' }}>未收到回复</span>
                          )}
                          <span>{msg.createdAt}</span>
                        </div>
                      </div>
                    </div>
                  );
                }

                const latencyText = formatLatencyHint(msg.latencyMs);
                const isCopied = copiedMessageId === msg.id;

                return (
                  <div key={msg.id} className="copilot-reveal flex justify-start">
                    <article
                      className="w-full max-w-[94%] overflow-hidden"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        borderTopLeftRadius: 'var(--radius-xs)',
                        backgroundColor: 'var(--bg-surface-elevated)',
                        border: '1px solid var(--border-subtle)',
                        boxShadow: 'var(--shadow-xs)',
                      }}
                    >
                      {/* AI 导师小标头 + 透明技能模式 / 已翻阅参考徽章 */}
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
                        style={{
                          borderBottom: '1px solid var(--border-subtle)',
                          backgroundColor:
                            'color-mix(in srgb, var(--bg-surface-subtle) 50%, var(--bg-surface-elevated))',
                        }}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <div className="inline-flex shrink-0 items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                            <Sparkles
                              className="h-3.5 w-3.5 shrink-0"
                              style={{ color: 'var(--accent)' }}
                              strokeWidth={2}
                            />
                            <span style={{ color: 'var(--text-primary)' }}>AI 伴学导师</span>
                          </div>

                          {msg.activeCommand && (
                            <span
                              className="skill-mode-badge inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] font-semibold"
                              title={`本次启用斜杠命令 /${msg.activeCommand}`}
                            >
                              <Terminal className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                              <span>模式 /{msg.activeCommand}</span>
                            </span>
                          )}

                          {msg.skillReferencesUsed && msg.skillReferencesUsed.length > 0 && (
                            <span
                              className="skill-ref-badge inline-flex max-w-full items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium"
                              title={`本轮按需翻阅参考：${msg.skillReferencesUsed.join('、')}`}
                            >
                              <BookOpen className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                              <span className="truncate">
                                已翻阅参考：
                                {msg.skillReferencesUsed
                                  .map(formatSkillReferenceName)
                                  .join('、')}
                              </span>
                            </span>
                          )}
                        </div>

                        <span
                          className="shrink-0 text-[11px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {msg.createdAt}
                        </span>
                      </div>

                      {/* 轻量安全排版正文 */}
                      <div
                        data-selectable="true"
                        className="px-4 py-3"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <FormattedReplyBody content={msg.content} />
                      </div>

                      {/* 底部元信息与复制按钮 */}
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
                        style={{ borderTop: '1px solid var(--border-subtle)' }}
                      >
                        <div
                          className="flex flex-wrap items-center gap-2.5 text-[11px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {typeof msg.totalTokens === 'number' && msg.totalTokens > 0 && (
                            <span className="inline-flex items-center gap-1">
                              <Zap className="h-3 w-3" strokeWidth={2} />
                              <span>{msg.totalTokens} Tokens</span>
                            </span>
                          )}
                          {latencyText && (
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-3 w-3" strokeWidth={2} />
                              <span>{latencyText}</span>
                            </span>
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleCopyReply(msg.id, msg.content)}
                          className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            color: isCopied ? 'var(--status-on)' : 'var(--text-secondary)',
                          }}
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3.5 w-3.5" strokeWidth={2.2} />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.9} />
                              <span>复制内容</span>
                            </>
                          )}
                        </button>
                      </div>
                    </article>
                  </div>
                );
              })}

              {/* 发送中克制加载气泡 */}
              {sending && (
                <div className="copilot-reveal flex justify-start">
                  <div
                    className="inline-flex items-center gap-2.5 px-4 py-3 text-[length:var(--font-size-xs)]"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--bg-surface-elevated)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                    <span>正在结合上下文整理回答</span>
                    <span className="inline-flex items-center gap-1" aria-hidden="true">
                      <span
                        className="copilot-thinking-dot h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: 'var(--accent)' }}
                      />
                      <span
                        className="copilot-thinking-dot h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: 'var(--accent)' }}
                      />
                      <span
                        className="copilot-thinking-dot h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: 'var(--accent)' }}
                      />
                    </span>
                  </div>
                </div>
              )}

              {/* 请求失败内联恢复卡片：保留提问，支持一键重试、回填编辑或直达模型配置 */}
              {failedTurn && !sending && (
                <div
                  role="alert"
                  className="copilot-reveal space-y-2.5 px-4 py-3 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor:
                      failedTurn.status === 400
                        ? 'var(--status-off-soft)'
                        : 'var(--status-bad-soft)',
                    border: `1px solid ${
                      failedTurn.status === 400
                        ? 'var(--status-off-border)'
                        : 'var(--status-bad-border)'
                    }`,
                    color:
                      failedTurn.status === 400 ? 'var(--status-off)' : 'var(--status-bad)',
                  }}
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
                    <div className="min-w-0 leading-relaxed">{failedTurn.detail}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    <button
                      type="button"
                      onClick={handleRetryFailed}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 font-semibold transition-opacity hover:opacity-90"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      <span>重试发送</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleRestoreFailedToInput}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 font-medium transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <PenLine className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>放回输入框修改</span>
                    </button>

                    {showConfigBtnOnError && (
                      <button
                        type="button"
                        onClick={() => openSettings('llm')}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 font-semibold transition-opacity hover:opacity-90"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--accent)',
                          color: 'var(--text-on-accent)',
                        }}
                      >
                        <Settings className="h-3.5 w-3.5" strokeWidth={2} />
                        <span>去配置模型</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* 底部输入发送区 */}
        <div
          data-tour="copilot-input"
          className="shrink-0 space-y-2 px-4 py-3"
          style={{
            borderTop: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          {/* 对话窗快捷拉取进行中 / 已识别安装指令提示条（零大模型 Token） */}
          {quickFetchingSkill ? (
            <div className="copilot-skill-detect-bar copilot-reveal flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]">
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2.2}
              />
              <span>正在纯文本安全拉取 Skill 预览（零脚本执行、不消耗大模型 Token）…</span>
            </div>
          ) : detectedSkillCmd ? (
            <div className="copilot-skill-detect-bar copilot-reveal flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11.5px]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--accent)' }}
                  strokeWidth={2}
                />
                <span>
                  已识别为 <strong>{detectedSkillCmd.summaryLabel}</strong> · 按 Enter 纯文本安全拉取预览，不消耗大模型 Token
                </span>
              </span>
              <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {selectedGoal ? `目标：${selectedGoal.title}` : '拉取后可选目标或存技能库'}
              </span>
            </div>
          ) : null}

          {/* 快捷拉取失败内联恢复条（保留输入内容，支持重试或一键转本地上传） */}
          {quickFetchError && !quickFetchingSkill && (
            <div
              role="alert"
              className="copilot-reveal flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                color: 'var(--status-bad)',
              }}
            >
              <span className="inline-flex min-w-0 flex-1 items-start gap-1.5 leading-snug">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span>{quickFetchError.detail}</span>
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void executeQuickGitSkillFetch(quickFetchError.commandOrUrl)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 font-semibold"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <RotateCcw className="h-3 w-3 shrink-0" />
                  <span>重试</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setQuickFetchError(null);
                    openSkillDrawer('import', 'upload');
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 font-semibold"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--accent)',
                  }}
                >
                  <Upload className="h-3 w-3" />
                  <span>改用本地上传</span>
                </button>
                <button
                  type="button"
                  onClick={() => setQuickFetchError(null)}
                  aria-label="关闭拉取错误提示"
                  className="flex h-6 w-6 cursor-pointer items-center justify-center"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 完整技能包快捷模式胶囊条（默认展示前 6 个 + 展开全部） */}
          {activeSkillCommands.length > 0 && (
            <div
              aria-label="已激活技能快捷斜杠命令"
              className="flex flex-wrap items-center gap-1.5"
            >
              <span
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <Terminal className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                <span>快捷模式</span>
              </span>

              {(showAllQuickCommands
                ? activeSkillCommands
                : activeSkillCommands.slice(0, QUICK_COMMANDS_COLLAPSED_LIMIT)
              ).map((cmd) => (
                <button
                  key={cmd.name}
                  type="button"
                  disabled={sending || quickFetchingSkill}
                  onClick={() => handlePickSlashCommand(cmd.name)}
                  title={cmd.description ? `/${cmd.name} · ${cmd.description}` : `/${cmd.name}`}
                  className="skill-cmd-chip inline-flex cursor-pointer items-center px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-medium"
                >
                  /{cmd.name}
                </button>
              ))}

              {activeSkillCommands.length > QUICK_COMMANDS_COLLAPSED_LIMIT && (
                <button
                  type="button"
                  disabled={sending || quickFetchingSkill}
                  onClick={() => setShowAllQuickCommands((prev) => !prev)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    color: 'var(--accent)',
                  }}
                >
                  <span>
                    {showAllQuickCommands
                      ? '收起'
                      : `展开全部 (${activeSkillCommands.length})`}
                  </span>
                  {showAllQuickCommands ? (
                    <ChevronUp className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  )}
                </button>
              )}
            </div>
          )}

          {/* 输入框外层容器（承载向上弹起的 `/` 斜杠命令实时联想浮层） */}
          <div className="relative">
            {slashPopoverOpen && (
              <div
                role="listbox"
                aria-label="技能斜杠命令联想"
                className="skill-slash-popover absolute right-0 bottom-full left-0 z-30 mb-2 overflow-hidden"
              >
                <div
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                  style={{
                    borderBottom: '1px solid var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Terminal
                      className="h-3 w-3 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                    <span>技能斜杠命令 ({matchedSlashCommands.length})</span>
                  </span>
                  <span
                    className="shrink-0 whitespace-nowrap font-[family-name:var(--font-mono)] text-[10.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    ↑↓ 选择 · Tab/Enter 补全 · Esc 关闭
                  </span>
                </div>

                <div
                  ref={slashListRef}
                  className="flex max-h-[220px] flex-col gap-0.5 overflow-y-auto p-1.5"
                >
                  {matchedSlashCommands.map((cmd, idx) => {
                    const active = idx === Math.min(slashActiveIdx, matchedSlashCommands.length - 1);
                    return (
                      <button
                        key={cmd.name}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-slash-idx={idx}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSlashActiveIdx(idx)}
                        onClick={() => handlePickSlashCommand(cmd.name)}
                        className={`skill-slash-item flex w-full cursor-pointer items-center justify-between gap-3 px-2.5 py-2 text-left ${
                          active ? 'skill-slash-item--active' : ''
                        }`}
                      >
                        <div className="flex min-w-0 flex-1 items-baseline gap-2">
                          <span
                            className="shrink-0 whitespace-nowrap font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold"
                            style={{ color: active ? 'var(--accent)' : 'var(--text-primary)' }}
                          >
                            /{cmd.name}
                          </span>
                          {cmd.description && (
                            <span
                              className="min-w-0 flex-1 truncate text-[11.5px]"
                              style={{ color: 'var(--text-secondary)' }}
                              title={cmd.description}
                            >
                              {cmd.description}
                            </span>
                          )}
                        </div>
                        {hasMultipleCommandSkills && (
                          <span
                            className="max-w-[110px] shrink-0 truncate rounded-full px-1.5 py-0.2 text-[10px]"
                            style={{
                              backgroundColor: 'var(--bg-surface-subtle)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {cmd.skillName}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div
              className="copilot-focus-ring flex items-end gap-2 px-3 py-2"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-default)',
              }}
            >
              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setSlashDismissed(false);
                  if (quickFetchError) setQuickFetchError(null);
                }}
                onKeyDown={handleTextareaKeyDown}
                disabled={sending || quickFetchingSkill}
                maxLength={MAX_MESSAGE_LENGTH}
                placeholder={
                  activeSkillCommands.length > 0
                    ? '输入 / 呼出技能斜杠命令，或直接提问 / 粘贴 GitHub 链接安装 Skill…'
                    : selectedGoal
                      ? `围绕「${selectedGoal.title}」提问，或粘贴 GitHub 链接 / /install 安装 Skill…`
                      : '输入想弄懂的概念或卡点，也可直接粘贴 GitHub 链接 / /install 安装 Skill…'
                }
                aria-label="输入伴学提问或 Skill 安装指令"
                className="max-h-[136px] min-h-[26px] flex-1 resize-none border-0 bg-transparent py-1 text-[length:var(--font-size-sm)] leading-relaxed outline-none disabled:opacity-60"
                style={{ color: 'var(--text-primary)' }}
              />

              <button
                type="button"
                onClick={handleSubmitDraft}
                disabled={sending || quickFetchingSkill || !draft.trim()}
                aria-label={detectedSkillCmd ? '安全拉取 Skill 预览' : '发送提问'}
                className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                }}
              >
                {quickFetchingSkill ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                    <span>拉取中</span>
                  </>
                ) : sending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                    <span>思考中</span>
                  </>
                ) : detectedSkillCmd ? (
                  <>
                    <Download className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>拉取 Skill</span>
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>发送</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>
              {activeSkillCommands.length > 0
                ? '输入 / 快速联想技能命令 · 支持直接粘贴 GitHub 完整技能包链接或 /install 安装 · Enter 发送'
                : '支持直接粘贴 GitHub Skill 链接或输入 /install 安装到当前目标 · Enter 发送'}
            </span>
            {draft.length > 3200 && (
              <span className="tabular-nums">
                {draft.length} / {MAX_MESSAGE_LENGTH}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* ==================== 右栏：100% 离线可用的认知卡档案库 ==================== */}
      <aside
        aria-label="我的认知卡档案库"
        className="surface-card flex min-h-[420px] w-full shrink-0 flex-col overflow-hidden lg:min-h-0 lg:w-[348px] xl:w-[360px]"
      >
        {/* 档案库顶部栏 */}
        <div
          className="shrink-0 space-y-2.5 px-4 py-3.5"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'color-mix(in srgb, var(--bg-surface-subtle) 45%, var(--bg-surface))',
          }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <BookMarked
                  className="h-4 w-4 shrink-0"
                  style={{ color: 'var(--warm-wood)' }}
                  strokeWidth={2}
                />
                <h2
                  className="m-0 truncate text-[length:var(--font-size-base)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  我的认知卡档案库
                </h2>
                <span
                  className="px-1.5 py-0.5 text-[11px] font-semibold tabular-nums"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {archiveStats.all}
                </span>
              </div>
              <p
                className="m-0 mt-0.5 truncate text-[11.5px]"
                style={{ color: 'var(--text-muted)' }}
                title={
                  selectedGoal
                    ? `已按「${selectedGoal.title}」筛选 · 离线随时查阅`
                    : '全部最近认知卡（最多 30 条） · 离线随时查阅'
                }
              >
                {selectedGoal
                  ? `按目标「${selectedGoal.title}」筛选`
                  : '全部最近记录（最多 30 条）'}
              </p>
            </div>

            {/* 随手记一条轻按钮：展开内联 FeynmanCheckPanel */}
            <button
              type="button"
              onClick={() => setComposerOpen((prev) => !prev)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-colors"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: composerOpen ? 'var(--bg-surface-subtle)' : 'var(--accent-soft)',
                border: `1px solid ${composerOpen ? 'var(--border-default)' : 'var(--accent-border)'}`,
                color: composerOpen ? 'var(--text-secondary)' : 'var(--accent)',
              }}
            >
              {composerOpen ? (
                <>
                  <X className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>收起</span>
                </>
              ) : (
                <>
                  <PenLine className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>随手记一条</span>
                </>
              )}
            </button>
          </div>

          {/* 轻量状态筛选胶囊：全部 / 已验收 / 待补验 */}
          <div className="flex items-center gap-1.5">
            {(
              [
                { id: 'all', label: '全部', count: archiveStats.all },
                { id: 'verified', label: '已验收', count: archiveStats.verified },
                { id: 'unverified', label: '待补验', count: archiveStats.unverified },
              ] as const
            ).map((tab) => {
              const active = archiveFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setArchiveFilter(tab.id)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11.5px] font-medium transition-colors"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <span>{tab.label}</span>
                  <span className="tabular-nums opacity-80">{tab.count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 档案库内容滚动区 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
          {/* 内联「随手记一条」FeynmanCheckPanel（绑定当前选中 goalId，直接沉淀认知卡） */}
          {composerOpen && (
            <div className="copilot-reveal">
              <FeynmanCheckPanel
                variant="drawer"
                goalId={selectedGoalId}
                goalTitle={selectedGoal?.title}
                onCancel={() => setComposerOpen(false)}
                onSaved={handleUpsertReflection}
                onEvaluated={(updated) => handleUpsertReflection(updated)}
                onDataChanged={onReflectionMutated}
              />
            </div>
          )}

          {/* 加载错误条 */}
          {reflectionsError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                color: 'var(--status-bad)',
              }}
            >
              <span className="min-w-0 leading-snug">{reflectionsError}</span>
              <button
                type="button"
                onClick={() => void fetchReflections(selectedGoalId)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-semibold underline underline-offset-2"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={2} />
                <span>重试</span>
              </button>
            </div>
          )}

          {/* 加载骨架 / 列表 / 空态 */}
          {reflectionsLoading ? (
            <div className="space-y-2.5">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-24 animate-pulse"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                  }}
                />
              ))}
            </div>
          ) : filteredReflections.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center px-4 py-8 text-center"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px dashed var(--border-default)',
              }}
            >
              <BookMarked
                className="mb-2.5 h-6 w-6"
                style={{ color: 'var(--text-muted)' }}
                strokeWidth={1.7}
              />
              {reflections.length > 0 ? (
                <>
                  <p
                    className="m-0 text-[length:var(--font-size-sm)] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    当前筛选下暂无认知卡
                  </p>
                  <p
                    className="m-0 mt-1 text-[length:var(--font-size-xs)]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    切换回「全部」即可查看该范围内的 {reflections.length} 条记录
                  </p>
                  <button
                    type="button"
                    onClick={() => setArchiveFilter('all')}
                    className="mt-3 shrink-0 cursor-pointer whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--accent)',
                    }}
                  >
                    查看全部记录
                  </button>
                </>
              ) : (
                <>
                  <p
                    className="m-0 text-[length:var(--font-size-sm)] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {selectedGoal
                      ? `「${selectedGoal.title}」还没有认知卡`
                      : '认知卡档案库还是空的'}
                  </p>
                  <p
                    className="m-0 mt-1 text-[length:var(--font-size-xs)] leading-relaxed"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    专注收工后写下 10 秒大白话心得，或现在就随手记一条，离线也能随时回看复习。
                  </p>
                  {!composerOpen && (
                    <button
                      type="button"
                      onClick={() => setComposerOpen(true)}
                      className="mt-3 inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      <PenLine className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>现在随手记一条</span>
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredReflections.map((item) => (
                <ReflectionCard
                  key={item.id}
                  reflection={item}
                  showDate
                  compact
                  onUpdated={handleCardUpdated}
                  onDeleted={handleCardDeleted}
                />
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* ==================== 共享「目标专属 Skill 管理与安装中心」抽屉 ==================== */}
      <GoalSkillDrawer
        open={skillDrawerOpen}
        goal={selectedGoal}
        allGoals={activeGoals}
        initialView={skillDrawerView}
        initialChannel={skillDrawerChannel}
        onClose={() => setSkillDrawerOpen(false)}
        onChanged={() => {
          setContextUsedFromServer(null);
          void fetchGoalSkills(selectedGoalId);
        }}
      />

      {/* ==================== 对话窗快捷拉取弹出的「Skill 安全安装预览确认卡」 ==================== */}
      {quickInstallDraft && (
        <SkillPreviewConfirmCard
          variant="modal"
          draft={quickInstallDraft}
          targetGoal={selectedGoal}
          targetGoalActiveCount={activeGoalSkills.length}
          allowGoalPicker
          availableGoals={activeGoals}
          backLabel="取消安装"
          onBack={() => setQuickInstallDraft(null)}
          onSaved={handleQuickInstallSaved}
          onBatchSaved={handleQuickBatchInstallSaved}
        />
      )}
    </div>
  );
}
