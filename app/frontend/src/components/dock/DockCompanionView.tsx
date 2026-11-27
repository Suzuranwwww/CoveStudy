/**
 * Phase 3 · 380px 贴边伴学条专属紧凑视图（DockCompanionView）。
 *
 * 专治 340~380px 窄屏的极简伴学美学（兼容全网一切外部课软与学习版 Via 净化窗）：
 * 1. 顶部原生拖动控制栏：品牌微标 / 置顶图钉开关 / 左右贴边切换 / 展开大窗 / 最小化与关闭（仅桌面壳）；
 * 2. 权威迷你专注条（红线 T-06）：复用后端权威专注会话，闲时一键 25m / 45m 开局，进行中防漂移实时跳秒 + 结束结算；
 * 3. 双页签「速记 | 伴学 AI」常驻挂载切换不丢草稿：
 *    - 速记：资料下拉选择 + 净化窗实时网址探测与「抓取当前网页」+ Ctrl+Enter 极速落盘笔记 + 最近笔记列表；
 *    - 伴学 AI：绑定目标（自动享 V1.6 专属 Skill）+ 五档思考强度 + 全局 Ctrl+V 剪贴板截图自动压缩（≤1280px / ≤1.2MB）
 *      + 点击上传兜底 + 透明 context_used 与一键「存为当前资料笔记」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertCircle,
  AppWindow,
  Bookmark,
  BookmarkPlus,
  BookOpen,
  Brain,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Columns2,
  Compass,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  Headphones,
  HelpCircle,
  ImagePlus,
  Link2,
  Loader2,
  Maximize2,
  Minus,
  NotebookPen,
  PanelLeft,
  PanelRight,
  Pin,
  PinOff,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Square,
  Target,
  Terminal,
  Timer,
  Trash2,
  Unlink,
  WifiOff,
  X,
} from 'lucide-react';
import { api, ApiError, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { formatSeconds } from '@/components/cabin/cabinUtils';
import {
  formatClockMMSS,
  parseLocalDateTime,
} from '@/components/focus/focusUtils';
import {
  applySlashCommandToDraft,
  collectActiveSkillCommands,
  filterSkillCommands,
  formatSkillReferenceName,
  parseLeadingSlashQuery,
} from '@/components/skills/skillUtils';
import {
  LiveSummaryModal,
  type CapturedBoardImage,
} from '@/components/dock/LiveSummaryModal';
import { useTour } from '@/components/tour/TourContext';
import {
  createDragRegionHandlers,
  useDesktopWindow,
  type DockSide,
  type ExternalWindowEntry,
  type PurifyWindowState,
} from '@/utils/desktopBridge';
import type {
  ActiveSessionOut,
  AiChatMessageIn,
  AiLiveSummarizeOut,
  AsrEngineStatusOut,
  FocusSessionOut,
  GoalOut,
  GoalSkillOut,
  LiveAsrStatusOut,
  NoteAnchorType,
  ReasoningEffortLevel,
  ResourceNoteOut,
  ResourceOut,
  ResourceType,
} from '@/types/api';
import '@/components/dock/dock.css';

export interface DockCompanionViewProps {
  /** 后端权威进行中专注会话（红线 T-06） */
  activeSession: ActiveSessionOut | null;
  /** 是否正在请求开启专注 */
  startingFocus: boolean;
  /** 是否正在请求结束结算 */
  endingFocus: boolean;
  /** 迷你专注条一键开局回调（不弹出大屏工作台遮挡伴学条） */
  onStartFocus: (plannedMins: number) => void;
  /** 迷你专注条结束结算回调（由后端权威反算真实时长并刷新首页汇总） */
  onEndFocus: (sessionId: number, completed: boolean) => Promise<FocusSessionOut | null>;
  /** 退出贴边伴学（桌面壳还原大窗，普通浏览器退出窄屏预览） */
  onExitDock: () => void;
  /** 是否处于普通浏览器 380px 模拟预览态 */
  previewMode?: boolean;
  /** 浏览器预览态停靠方向 */
  previewSide?: DockSide;
  /** 浏览器预览态切换停靠方向 */
  onPreviewSideChange?: (side: DockSide) => void;
  /** 数据变更后通知主应用联动刷新首页/日历信号 */
  onDataChanged?: () => void;
}

type DockTabId = 'notes' | 'ai';

interface DockAttachedImage {
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
  sourceLabel: string;
}

interface DockChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  imageThumb?: string;
  contextUsed?: string;
  activeCommand?: string;
  skillReferencesUsed?: string[];
  totalTokens?: number;
  latencyMs?: number;
  savedToNote?: boolean;
}

const LAST_RESOURCE_KEY = 'study_companion_cabin_last_resource_v1';
const DOCK_IMAGE_MAX_LONG_EDGE = 1280;
/** 软控 1.2MB Data URL 上限，安全低于后端 1.5MB 硬限制 */
const DOCK_IMAGE_MAX_CHARS = 1_200_000;
const PURIFY_POLL_INTERVAL_MS = 4000;
const LIVE_POLL_INTERVAL_MS = 1500;
const CLOCK_TICK_MS = 500;

interface BoundExternalWindow {
  hwnd: number;
  title: string;
  processName: string;
}

const EMPTY_LIVE_STATUS: LiveAsrStatusOut = {
  audio_pkg_installed: false,
  asr_engine_ready: false,
  ready: false,
  installing_audio: false,
  recording: false,
  language: 'auto',
  device_name: '',
  elapsed_sec: 0,
  segment_count: 0,
  transcript_chars: 0,
  recent_segments: [],
  error: '',
};

/** 贴边伴学引导专用：纯内存演示听写状态（零 API 请求、零落库、退出引导瞬间自动清除）。 */
const DEMO_LIVE_STATUS: LiveAsrStatusOut = {
  audio_pkg_installed: true,
  asr_engine_ready: true,
  ready: true,
  installing_audio: false,
  recording: false,
  language: 'zh',
  device_name: '演示系统声音通道',
  elapsed_sec: 1842,
  segment_count: 68,
  transcript_chars: 2640,
  recent_segments: [
    {
      start: 252,
      end: 264,
      label: '04:12',
      text: '基期量等于现期量除以一加增长率，选项差距大时可直接截位直除。',
    },
  ],
  error: '',
};

/** 贴边伴学引导专用：纯内存示例四段学霸复盘讲义（0 Token、仅展示用）。 */
const DEMO_LIVE_SUMMARY_RESULT: AiLiveSummarizeOut = {
  summary_markdown: [
    '### 一、本节核心脉络',
    '- [04:12] **基期量速算逻辑**：围绕 `基期量 = 现期量 / (1 + r)`，先看选项差距再定截位，避免盲目精算耗费考场时间。',
    '- [14:35] **截位直除口诀**：选项差距大于 10% 截两位，差距在 5%~10% 截三位，既快又稳。',
    '',
    '### 二、板书与高频易错点',
    '- [19:08] 当增长率 `|r| <= 5%` 时可用化除为乘估算，注意增速正负方向相反。',
    '> 避坑提醒：题目问“比上年增长多少”求的是增长量，别错算成基期量。',
    '',
    '### 三、课后 3 道速测自检',
    '1. 现期量 4820、增长率 +12.4%，选项首位不同时应截几位直除？',
    '2. 增长率为 -3.2% 时，化除为乘估算括号内应取加号还是减号？',
    '3. 结合 [14:35] 例题，说出区分“基期量”与“基期和差”的 1 个关键词。',
    '',
    '### 四、下一步巩固微行动',
    '- 用 15 分钟速刷 6 道基期量截位真题，并把错因记成 1 条认知卡。',
  ].join('\n'),
  context_used: '教程演示样本 · 融合 68 句离线逐字稿与 1 张板书抓图（纯内存预览）',
  segment_count: 68,
  elapsed_sec: 1842,
  total_tokens: 0,
  latency_ms: 0,
};

/** 从外部窗口标题与进程名提炼 380px 窄条可读的精简展示名（绝不写死任何软件名）。 */
function compactWindowLabel(title: string, processName: string): string {
  const cleaned = title.trim();
  if (cleaned) {
    const segments = cleaned.split(/\s+[-–—|]\s+/).filter(Boolean);
    const candidate = segments.length > 0 ? segments[0].trim() : cleaned;
    const picked = candidate.length >= 2 ? candidate : cleaned;
    return picked.length > 14 ? `${picked.slice(0, 13)}…` : picked;
  }
  const proc = processName.replace(/\.exe$/i, '').trim();
  return proc || '外部软件';
}

const DOCK_EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffortLevel;
  label: string;
  hint: string;
}> = [
  { value: 'auto', label: '智能', hint: '智能省流：按当前模型默认配置与任务自动选档' },
  { value: 'none', label: '关闭', hint: '关闭思考链：响应最快、最省 Token' },
  { value: 'low', label: '轻度', hint: '轻度思考：条理清晰且响应敏捷' },
  { value: 'high', label: '深度', hint: '深度思考：适合解题拆解与概念深挖' },
  { value: 'max', label: '极致', hint: '极致思考：最高推理深度（耗时较长）' },
];

const QUICK_AI_PROMPTS = [
  '解释这张截图里的核心知识点与逻辑',
  '帮我拆解这道题的解题思路与易错点',
  '用通俗类比讲透刚才卡住的这个概念',
] as const;

const RESOURCE_TYPE_PREFIX: Record<ResourceType, string> = {
  web: '网页',
  video: '视频',
  pdf: 'PDF',
};

function loadLastSelectedResourceId(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_RESOURCE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** 从网址提炼适合做笔记锚点标签的短标题（严格 ≤ 60 字）。 */
function buildShortWebAnchorLabel(rawUrl: string, fallbackTitle = ''): string {
  const cleaned = rawUrl.trim();
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.replace(/^www\./i, '');
    const pageParam = parsed.searchParams.get('p');
    const pathSegs = parsed.pathname.split('/').filter(Boolean);
    const tail = pathSegs.length > 0 ? pathSegs[pathSegs.length - 1] : '';
    const pieces = [host];
    if (pageParam) {
      pieces.push(`P${pageParam}`);
    } else if (tail && tail.length <= 24) {
      pieces.push(tail);
    }
    return pieces.join(' · ').slice(0, 60);
  } catch {
    return (fallbackTitle.trim() || '网页摘录').slice(0, 60);
  }
}

/** 从完整网址提取干净域名+短路径用于状态条紧凑展示。 */
function formatCompactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, '');
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    const query = parsed.searchParams.get('p') ? `?p=${parsed.searchParams.get('p')}` : '';
    const combined = `${host}${path}${query}`;
    return combined.length > 36 ? `${combined.slice(0, 35)}…` : combined;
  } catch {
    return rawUrl.slice(0, 36);
  }
}

function isHttpUrl(raw: string): boolean {
  return /^https?:\/\/\S+/i.test(raw.trim());
}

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

/**
 * 离屏 Canvas 压缩剪贴板或本地图片为受控 JPEG Data URL：
 * - 长边严格 ≤ 1280px；
 * - Data URL 长度严格 ≤ 1.2MB（安全低于后端 1.5MB 硬限）。
 */
async function compressImageBlobToJpeg(
  blob: Blob,
  sourceLabel: string,
): Promise<DockAttachedImage> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败，请重新截图或更换图片格式'));
      el.src = objectUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (srcW <= 0 || srcH <= 0) {
      throw new Error('未能读取图片尺寸，请重新截图后再试');
    }

    const renderBounded = (maxEdge: number, startQuality: number) => {
      const longEdge = Math.max(srcW, srcH);
      const scale = longEdge > maxEdge ? maxEdge / longEdge : 1;
      const outW = Math.max(2, Math.round(srcW * scale));
      const outH = Math.max(2, Math.round(srcH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('画布初始化失败，请重试');
      }
      // 读取当前设计令牌表面底色铺底，避免透明 PNG 转 JPEG 出现黑边且保持零硬编码色值
      const surfaceFill =
        window
          .getComputedStyle(document.documentElement)
          .getPropertyValue('--bg-surface-elevated')
          .trim() || 'Canvas';
      ctx.fillStyle = surfaceFill;
      ctx.fillRect(0, 0, outW, outH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, srcW, srcH, 0, 0, outW, outH);

      let quality = startQuality;
      let dataUrl = canvas.toDataURL('image/jpeg', quality);
      while (dataUrl.length > DOCK_IMAGE_MAX_CHARS && quality > 0.42) {
        quality = Math.max(0.4, Number((quality - 0.08).toFixed(2)));
        dataUrl = canvas.toDataURL('image/jpeg', quality);
      }
      return { dataUrl, width: outW, height: outH };
    };

    let result = renderBounded(DOCK_IMAGE_MAX_LONG_EDGE, 0.86);
    if (result.dataUrl.length > DOCK_IMAGE_MAX_CHARS) {
      result = renderBounded(Math.round(DOCK_IMAGE_MAX_LONG_EDGE * 0.75), 0.72);
    }
    if (result.dataUrl.length > DOCK_IMAGE_MAX_CHARS) {
      throw new Error('截图体积过大，请缩小截图范围后重试');
    }

    const sizeKb = Math.max(1, Math.round((result.dataUrl.length * 0.75) / 1024));
    return {
      dataUrl: result.dataUrl,
      width: result.width,
      height: result.height,
      sizeKb,
      sourceLabel,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function DockCompanionView({
  activeSession,
  startingFocus,
  endingFocus,
  onStartFocus,
  onEndFocus,
  onExitDock,
  previewMode = false,
  previewSide = 'right',
  onPreviewSideChange,
  onDataChanged,
}: DockCompanionViewProps) {
  const {
    homeSummary,
    llmHealth,
    openSettings,
    setActiveModuleId,
    refreshLlmHealth,
    showToast,
  } = useApp();
  const { activeDemoKey, startTour, closeTour } = useTour();

  const {
    isFramelessDesktop,
    isDocked,
    dockSide,
    alwaysOnTop,
    canDock,
    canPurifyWindow,
    canSnapExternalWindow,
    startDrag,
    minimize,
    close,
    enterDockMode,
    setAlwaysOnTop,
    openPurifyWindow,
    getPurifyWindowState,
    listExternalWindows,
    snapExternalWindow,
    captureExternalWindow,
  } = useDesktopWindow();

  const effectiveSide: DockSide = isDocked ? dockSide : previewSide;
  const dragHandlers = createDragRegionHandlers({
    enabled: isFramelessDesktop,
    startDrag,
  });

  // 页签状态（双页签保持挂载，切换不丢草稿与对话）
  const [activeTab, setActiveTab] = useState<DockTabId>('notes');

  // 迷你专注条防漂移计时与结算确认
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [confirmingEnd, setConfirmingEnd] = useState<boolean>(false);
  const fallbackStartRef = useRef<{ sessionId: number; ms: number } | null>(null);

  // 资料与目标数据
  const [resources, setResources] = useState<ResourceOut[]>([]);
  const [goals, setGoals] = useState<GoalOut[]>([]);
  const [loadingResources, setLoadingResources] = useState<boolean>(true);
  const [selectedResourceId, setSelectedResourceId] = useState<number | null>(null);
  const userPickedResourceRef = useRef<boolean>(false);

  // 净化学习窗实时探测状态
  const [purifyState, setPurifyState] = useState<PurifyWindowState>({
    open: false,
    url: '',
    title: '',
    purify_enabled: false,
    resource_id: null,
  });
  const [capturingUrl, setCapturingUrl] = useState<boolean>(false);

  // 速记页签状态
  const [notes, setNotes] = useState<ResourceNoteOut[]>([]);
  const [loadingNotes, setLoadingNotes] = useState<boolean>(false);
  const [noteContent, setNoteContent] = useState<string>('');
  const [capturedUrl, setCapturedUrl] = useState<string>('');
  const [capturedAnchorLabel, setCapturedAnchorLabel] = useState<string>('');
  const [savingNote, setSavingNote] = useState<boolean>(false);
  const [confirmDeleteNoteId, setConfirmDeleteNoteId] = useState<number | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const notesReqSeqRef = useRef<number>(0);

  // 伴学 AI 页签状态
  const [selectedGoalId, setSelectedGoalId] = useState<string>('');
  const [activeGoalSkills, setActiveGoalSkills] = useState<GoalSkillOut[]>([]);
  const [thinkingEffort, setThinkingEffort] = useState<ReasoningEffortLevel>('auto');
  const [attachedImage, setAttachedImage] = useState<DockAttachedImage | null>(null);
  const [compressingImage, setCompressingImage] = useState<boolean>(false);
  const [chatMessages, setChatMessages] = useState<DockChatMessage[]>([]);
  const [chatInput, setChatInput] = useState<string>('');
  const [sendingChat, setSendingChat] = useState<boolean>(false);
  const [chatError, setChatError] = useState<{
    message: string;
    isVisionError: boolean;
    lastMessage: string;
  } | null>(null);
  const [savingMsgId, setSavingMsgId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; caption: string } | null>(
    null,
  );
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const chatListEndRef = useRef<HTMLDivElement | null>(null);
  const fileUploadRef = useRef<HTMLInputElement | null>(null);
  const goalSkillsSeqRef = useRef<number>(0);

  // V2.1 贴边窄屏 `/` 斜杠命令联想与极简下拉选单状态
  const [dockCmdMenuOpen, setDockCmdMenuOpen] = useState<boolean>(false);
  const [dockSlashDismissed, setDockSlashDismissed] = useState<boolean>(false);
  const [dockSlashActiveIdx, setDockSlashActiveIdx] = useState<number>(0);
  const dockComposerRef = useRef<HTMLDivElement | null>(null);
  const dockSlashListRef = useRef<HTMLDivElement | null>(null);

  // Phase 3 · T3.2d 伴学联动条：通用外部软件无感并排 + 抓左窗图库（内存最多留 2 张）
  const [boundWindow, setBoundWindow] = useState<BoundExternalWindow | null>(null);
  const [windowPickerOpen, setWindowPickerOpen] = useState<boolean>(false);
  const [externalWindows, setExternalWindows] = useState<ExternalWindowEntry[]>([]);
  const [loadingWindows, setLoadingWindows] = useState<boolean>(false);
  const [snappingHwnd, setSnappingHwnd] = useState<number | null>(null);
  const [snapError, setSnapError] = useState<string | null>(null);
  const [capturingExternal, setCapturingExternal] = useState<boolean>(false);
  const [capturedBoardGallery, setCapturedBoardGallery] = useState<CapturedBoardImage[]>([]);
  const linkWrapperRef = useRef<HTMLDivElement | null>(null);

  // Phase 3 · T3.2d 伴学联动条：WASAPI 系统声音实时听课与下课复盘状态
  const [liveStatus, setLiveStatus] = useState<LiveAsrStatusOut>(EMPTY_LIVE_STATUS);
  const [asrEngineStatus, setAsrEngineStatus] = useState<AsrEngineStatusOut | null>(null);
  const [liveSetupOpen, setLiveSetupOpen] = useState<boolean>(false);
  const [liveActionBusy, setLiveActionBusy] = useState<boolean>(false);
  const [confirmClearLive, setConfirmClearLive] = useState<boolean>(false);
  const [liveSummaryOpen, setLiveSummaryOpen] = useState<boolean>(false);
  const [liveSummaryResult, setLiveSummaryResult] = useState<AiLiveSummarizeOut | null>(null);
  const prevInstallingAudioRef = useRef<boolean>(false);
  const prevInstallingAsrRef = useRef<boolean>(false);
  const prevRecordingRef = useRef<boolean>(false);

  // 分场景引导纯内存演示态开关（零落库、零 Token，退出步骤立即还原真实状态）
  const showDemoSubtitle = activeDemoKey === 'dock-live-subtitle' && !liveStatus.recording;
  const showDemoSummary = activeDemoKey === 'dock-live-summary';

  // ---------------- 1. 迷你专注条防漂移时钟 ----------------

  const parsedStartedAtMs = useMemo(
    () => parseLocalDateTime(activeSession?.started_at),
    [activeSession?.started_at],
  );

  if (activeSession && parsedStartedAtMs === null) {
    if (
      !fallbackStartRef.current ||
      fallbackStartRef.current.sessionId !== activeSession.id
    ) {
      fallbackStartRef.current = { sessionId: activeSession.id, ms: Date.now() };
    }
  }

  useEffect(() => {
    if (!activeSession) {
      setConfirmingEnd(false);
      return;
    }
    setNowMs(Date.now());
    const syncClock = () => setNowMs(Date.now());
    const timerId = window.setInterval(syncClock, CLOCK_TICK_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncClock();
    };
    window.addEventListener('focus', syncClock);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('focus', syncClock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeSession]);

  const effectiveStartMs =
    parsedStartedAtMs ??
    (activeSession && fallbackStartRef.current?.sessionId === activeSession.id
      ? fallbackStartRef.current.ms
      : nowMs);
  const elapsedSec = activeSession ? Math.max(0, Math.floor((nowMs - effectiveStartMs) / 1000)) : 0;
  const plannedSec = activeSession ? Math.max(60, activeSession.planned_mins * 60) : 0;
  const isOvertime = Boolean(activeSession && elapsedSec >= plannedSec);
  const displayClock = activeSession
    ? isOvertime
      ? `+${formatClockMMSS(elapsedSec - plannedSec)}`
      : formatClockMMSS(plannedSec - elapsedSec)
    : '00:00';
  const focusProgressPct =
    activeSession && plannedSec > 0
      ? Math.min(100, Math.max(2, Math.round((elapsedSec / plannedSec) * 100)))
      : 0;

  // ---------------- 2. 加载资料列表、活跃目标与净化窗状态探测 ----------------

  const fetchResourcesAndGoals = useCallback(async () => {
    setLoadingResources(true);
    try {
      const [resList, goalList] = await Promise.all([
        api.getResources(),
        api.getGoals('active').catch(() => [] as GoalOut[]),
      ]);
      setResources(resList);
      setGoals(goalList);
      setSelectedResourceId((prev) => {
        if (prev && resList.some((r) => r.id === prev)) return prev;
        const savedId = loadLastSelectedResourceId();
        if (savedId && resList.some((r) => r.id === savedId)) return savedId;
        return resList[0]?.id ?? null;
      });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '加载学习资料失败'), 'error');
    } finally {
      setLoadingResources(false);
    }
  }, [showToast]);

  useEffect(() => {
    void fetchResourcesAndGoals();
  }, [fetchResourcesAndGoals]);

  const probePurifyWindow = useCallback(async (): Promise<PurifyWindowState | null> => {
    if (!canPurifyWindow) return null;
    const state = await getPurifyWindowState();
    setPurifyState(state);
    if (
      state.open &&
      state.resource_id != null &&
      !userPickedResourceRef.current
    ) {
      setSelectedResourceId((prev) => {
        if (resources.some((r) => r.id === state.resource_id)) {
          return state.resource_id;
        }
        return prev;
      });
    }
    return state;
  }, [canPurifyWindow, getPurifyWindowState, resources]);

  useEffect(() => {
    if (!canPurifyWindow) return;
    void probePurifyWindow();
    const timerId = window.setInterval(() => {
      void probePurifyWindow();
    }, PURIFY_POLL_INTERVAL_MS);
    const onFocus = () => {
      void probePurifyWindow();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('focus', onFocus);
    };
  }, [canPurifyWindow, probePurifyWindow]);

  const selectedResource = useMemo(
    () => resources.find((item) => item.id === selectedResourceId) ?? null,
    [resources, selectedResourceId],
  );

  // 选中资料变化时加载其笔记列表（最新优先）并默认联动绑定目标（若用户尚未手动选择）
  useEffect(() => {
    const seq = ++notesReqSeqRef.current;
    setConfirmDeleteNoteId(null);
    if (!selectedResource) {
      setNotes([]);
      return;
    }
    if (!selectedGoalId && selectedResource.goal_id != null) {
      setSelectedGoalId(String(selectedResource.goal_id));
    }
    setLoadingNotes(true);
    void api
      .getResourceNotes(selectedResource.id)
      .then((list) => {
        if (seq === notesReqSeqRef.current) {
          setNotes([...list].sort((a, b) => b.id - a.id));
        }
      })
      .catch(() => {
        if (seq === notesReqSeqRef.current) {
          setNotes([]);
        }
      })
      .finally(() => {
        if (seq === notesReqSeqRef.current) {
          setLoadingNotes(false);
        }
      });
  }, [selectedResource?.id]);

  // 伴学 AI 目标绑定变化时探测该目标激活的 V1.6 / V2.1 专属 Skill
  useEffect(() => {
    const seq = ++goalSkillsSeqRef.current;
    const gid = selectedGoalId ? Number(selectedGoalId) : null;
    setDockCmdMenuOpen(false);
    setDockSlashDismissed(false);
    setDockSlashActiveIdx(0);
    if (!gid) {
      setActiveGoalSkills([]);
      return;
    }
    void api
      .getGoalSkills(gid)
      .then((list) => {
        if (seq === goalSkillsSeqRef.current) {
          setActiveGoalSkills(list.filter((item) => item.enabled));
        }
      })
      .catch(() => {
        if (seq === goalSkillsSeqRef.current) {
          setActiveGoalSkills([]);
        }
      });
  }, [selectedGoalId]);

  const activeSkillCommands = useMemo(
    () => collectActiveSkillCommands(activeGoalSkills),
    [activeGoalSkills],
  );

  const dockLeadingSlashQuery = useMemo(
    () => parseLeadingSlashQuery(chatInput),
    [chatInput],
  );

  const dockMatchedCommands = useMemo(() => {
    if (dockLeadingSlashQuery !== null) {
      return filterSkillCommands(activeSkillCommands, dockLeadingSlashQuery);
    }
    return activeSkillCommands;
  }, [activeSkillCommands, dockLeadingSlashQuery]);

  const dockSlashAutoOpen =
    dockLeadingSlashQuery !== null &&
    !dockSlashDismissed &&
    dockMatchedCommands.length > 0 &&
    !sendingChat;

  const dockCommandPopoverVisible =
    activeSkillCommands.length > 0 &&
    !sendingChat &&
    (dockCmdMenuOpen || dockSlashAutoOpen);

  useEffect(() => {
    setDockSlashActiveIdx(0);
  }, [dockLeadingSlashQuery, dockMatchedCommands.length, dockCmdMenuOpen]);

  useEffect(() => {
    if (!dockCommandPopoverVisible || !dockSlashListRef.current) return;
    const activeEl = dockSlashListRef.current.querySelector<HTMLElement>(
      `[data-dock-slash-idx="${dockSlashActiveIdx}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [dockCommandPopoverVisible, dockSlashActiveIdx]);

  // 点击外部或按 Escape 收起贴边快捷命令选单
  useEffect(() => {
    if (!dockCmdMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        dockComposerRef.current &&
        event.target instanceof Node &&
        !dockComposerRef.current.contains(event.target)
      ) {
        setDockCmdMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDockCmdMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [dockCmdMenuOpen]);

  const handlePickDockSlashCommand = useCallback((commandName: string) => {
    setChatInput((prev) => applySlashCommandToDraft(prev, commandName));
    setDockCmdMenuOpen(false);
    setDockSlashDismissed(false);
    setDockSlashActiveIdx(0);
    window.setTimeout(() => {
      const el = chatInputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }, 0);
  }, []);

  useEffect(() => {
    chatListEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages.length, sendingChat]);

  // ---------------- 2B. 伴学联动条：WASAPI 实时听课状态轮询与窗口浮层关闭 ----------------

  const fetchLiveStatus = useCallback(async (): Promise<LiveAsrStatusOut | null> => {
    try {
      const next = await api.getLiveAsrStatus();
      setLiveStatus(next);

      if (prevInstallingAudioRef.current && !next.installing_audio) {
        if (next.audio_pkg_installed) {
          showToast('98KB 音频采集模块已安装就绪', 'success');
        } else if (next.error) {
          showToast(next.error, 'error');
        }
      }
      prevInstallingAudioRef.current = next.installing_audio;

      if (prevRecordingRef.current && !next.recording && next.error) {
        showToast(next.error, 'warning');
      }
      prevRecordingRef.current = next.recording;
      return next;
    } catch {
      return null;
    }
  }, [showToast]);

  const fetchAsrEngineStatus = useCallback(async (): Promise<AsrEngineStatusOut | null> => {
    try {
      const next = await api.getAsrStatus();
      setAsrEngineStatus(next);

      if (prevInstallingAsrRef.current && !next.installing) {
        if (next.ready) {
          showToast('230MB 本地离线听课引擎已就绪', 'success');
          void fetchLiveStatus();
        } else if (next.stage === 'cancelled') {
          showToast('已取消离线听课引擎安装', 'info');
        } else if (next.stage === 'failed' && next.error) {
          showToast(next.error, 'error');
        }
      }
      prevInstallingAsrRef.current = next.installing;
      return next;
    } catch {
      return null;
    }
  }, [fetchLiveStatus, showToast]);

  // 挂载时探测一次实时听课状态
  useEffect(() => {
    void fetchLiveStatus();
  }, [fetchLiveStatus]);

  // 录制中、装包中或展开内联引导卡时按 1.5s 轻轮询（卸载自动清理定时器）
  useEffect(() => {
    const shouldPollLive =
      liveStatus.recording ||
      liveStatus.installing_audio ||
      Boolean(asrEngineStatus?.installing) ||
      liveSetupOpen;
    if (!shouldPollLive) return;

    const timerId = window.setInterval(() => {
      void fetchLiveStatus();
      if (liveSetupOpen || asrEngineStatus?.installing) {
        void fetchAsrEngineStatus();
      }
    }, LIVE_POLL_INTERVAL_MS);

    return () => window.clearInterval(timerId);
  }, [
    asrEngineStatus?.installing,
    fetchAsrEngineStatus,
    fetchLiveStatus,
    liveSetupOpen,
    liveStatus.installing_audio,
    liveStatus.recording,
  ]);

  // 点击外部或按 Escape 收起外部窗口选择浮层
  useEffect(() => {
    if (!windowPickerOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        linkWrapperRef.current &&
        event.target instanceof Node &&
        !linkWrapperRef.current.contains(event.target)
      ) {
        setWindowPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setWindowPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [windowPickerOpen]);

  // ---------------- 2C. 外部软件无感并排、一键抓左窗与实时听课动作 ----------------

  const refreshExternalWindows = useCallback(async () => {
    setLoadingWindows(true);
    try {
      const list = await listExternalWindows();
      setExternalWindows(list);
    } finally {
      setLoadingWindows(false);
    }
  }, [listExternalWindows]);

  const handleToggleWindowPicker = useCallback(() => {
    if (!canSnapExternalWindow) {
      showToast('窗口并排与抓窗仅在桌面客户端可用', 'info');
      return;
    }
    setWindowPickerOpen((prev) => {
      const next = !prev;
      if (next) {
        setSnapError(null);
        void refreshExternalWindows();
      }
      return next;
    });
  }, [canSnapExternalWindow, refreshExternalWindows, showToast]);

  const handleSelectExternalWindow = useCallback(
    async (item: ExternalWindowEntry) => {
      if (snappingHwnd !== null) return;
      setSnappingHwnd(item.hwnd);
      setSnapError(null);
      try {
        const res = await snapExternalWindow(item.hwnd, effectiveSide, 380);
        if (res.ok === true) {
          setBoundWindow({
            hwnd: item.hwnd,
            title: item.title,
            processName: item.process_name,
          });
          setWindowPickerOpen(false);
          showToast('已无感并排', 'success');
        } else {
          const msg = res.error || '无法自动并排该窗口，请手动拖动至伴学条旁';
          setSnapError(msg);
          showToast(msg, 'warning');
        }
      } finally {
        setSnappingHwnd(null);
      }
    },
    [effectiveSide, showToast, snapExternalWindow, snappingHwnd],
  );

  const handleRealignBoundWindow = useCallback(async () => {
    if (!boundWindow || snappingHwnd !== null) return;
    setSnappingHwnd(boundWindow.hwnd);
    try {
      const res = await snapExternalWindow(boundWindow.hwnd, effectiveSide, 380);
      if (res.ok === true) {
        showToast('已重新对齐并排位置', 'success');
      } else {
        const msg = res.error || '重新对齐失败，请检查目标窗口是否仍处于打开状态';
        showToast(msg, 'warning');
        if (msg.includes('已关闭')) {
          setBoundWindow(null);
        }
      }
    } finally {
      setSnappingHwnd(null);
    }
  }, [boundWindow, effectiveSide, showToast, snapExternalWindow, snappingHwnd]);

  const handleUnbindExternalWindow = useCallback(() => {
    setBoundWindow(null);
    showToast('已解除左侧软件绑定', 'info');
  }, [showToast]);

  const handleCaptureLeftWindow = useCallback(async () => {
    if (!boundWindow || capturingExternal || sendingChat) return;
    setCapturingExternal(true);
    try {
      const res = await captureExternalWindow(boundWindow.hwnd);
      if (res.black_screen_blocked === true) {
        showToast(
          res.error ||
            '该外部软件可能开启了系统级防截屏保护（抓到的画面为纯黑），已阻止发送以免白白消耗 Token。建议开启「实时听课」或直接口述提问。',
          'warning',
        );
        return;
      }
      if (res.ok !== true) {
        const msg = res.error || '抓取外部窗口画面失败，请确认窗口未最小化后重试';
        showToast(msg, 'warning');
        if (msg.includes('已关闭')) {
          setBoundWindow(null);
        }
        return;
      }

      // 直接使用后端已压缩好的 data_url（严禁前端二次压缩或放大）
      const shortName = compactWindowLabel(boundWindow.title, boundWindow.processName);
      setAttachedImage({
        dataUrl: res.data_url,
        width: res.width,
        height: res.height,
        sizeKb: res.size_kb,
        sourceLabel: `左窗抓图 · ${shortName}`,
      });
      setChatError(null);
      setActiveTab('ai');
      window.setTimeout(() => chatInputRef.current?.focus(), 40);

      // 顺手存入内存板书图库（仅保留最近最多 2 张，供下课「收工复盘」校准公式）
      const nowTimeLabel =
        liveStatus.recording || liveStatus.elapsed_sec > 0
          ? formatSeconds(liveStatus.elapsed_sec)
          : new Date().toTimeString().slice(0, 5);
      const boardItem: CapturedBoardImage = {
        id: `board-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        dataUrl: res.data_url,
        width: res.width,
        height: res.height,
        sizeKb: res.size_kb,
        capturedAtLabel: nowTimeLabel,
        sourceTitle: shortName,
      };
      setCapturedBoardGallery((prev) => [...prev, boardItem].slice(-2));

      showToast(
        `已抓取左窗画面（${res.width}×${res.height} · ${res.size_kb}KB）`,
        'success',
      );
    } finally {
      setCapturingExternal(false);
    }
  }, [
    boundWindow,
    captureExternalWindow,
    capturingExternal,
    liveStatus.elapsed_sec,
    liveStatus.recording,
    sendingChat,
    showToast,
  ]);

  const handleStartLiveAsr = useCallback(async () => {
    if (liveActionBusy) return;
    setLiveActionBusy(true);
    try {
      const fresh = (await fetchLiveStatus()) ?? liveStatus;
      if (!fresh.ready) {
        setLiveSetupOpen((prev) => {
          const next = !prev;
          if (next) {
            void fetchAsrEngineStatus();
          }
          return next;
        });
        return;
      }
      const started = await api.startLiveAsr({ language: 'auto', clear_previous: false });
      setLiveStatus(started);
      prevRecordingRef.current = started.recording;
      setLiveSetupOpen(false);
      setConfirmClearLive(false);
      showToast('已开启实时听课（仅录系统声音 · 0 Token）', 'success');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '开启实时听课失败，请检查依赖与音频设备'), 'error');
      void fetchLiveStatus();
    } finally {
      setLiveActionBusy(false);
    }
  }, [fetchAsrEngineStatus, fetchLiveStatus, liveActionBusy, liveStatus, showToast]);

  const handleStopLiveAsr = useCallback(async () => {
    if (liveActionBusy) return;
    setLiveActionBusy(true);
    try {
      const stopped = await api.stopLiveAsr();
      setLiveStatus(stopped);
      prevRecordingRef.current = stopped.recording;
      if (stopped.segment_count > 0) {
        showToast(
          `已停止听写（共 ${stopped.segment_count} 句），点击「收工复盘」生成讲义`,
          'info',
        );
      } else {
        showToast('已停止实时听课', 'info');
      }
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '停止实时听课失败'), 'error');
    } finally {
      setLiveActionBusy(false);
    }
  }, [liveActionBusy, showToast]);

  const handleClearLiveAsr = useCallback(async (): Promise<boolean> => {
    if (liveActionBusy || liveStatus.recording) {
      if (liveStatus.recording) {
        showToast('实时听课录制中无法清空，请先停止录制', 'warning');
      }
      return false;
    }
    setLiveActionBusy(true);
    try {
      const cleared = await api.clearLiveAsr();
      setLiveStatus(cleared);
      setConfirmClearLive(false);
      setLiveSummaryResult(null);
      setCapturedBoardGallery([]);
      showToast('已清空本节逐字稿，可干净开启下一节课', 'info');
      return true;
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '清空本节逐字稿失败'), 'error');
      return false;
    } finally {
      setLiveActionBusy(false);
    }
  }, [liveActionBusy, liveStatus.recording, showToast]);

  const handleInstallLiveAudio = useCallback(async () => {
    if (liveStatus.installing_audio) return;
    try {
      const next = await api.installLiveAsrAudio();
      prevInstallingAudioRef.current = next.installing_audio;
      setLiveStatus(next);
      if (next.audio_pkg_installed) {
        showToast('98KB 音频采集模块已就绪', 'success');
      } else {
        showToast('正在后台安装 98KB 音频模块，几秒内完成…', 'info');
      }
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '安装音频采集模块失败'), 'error');
    }
  }, [liveStatus.installing_audio, showToast]);

  const handleInstallAsrEngine = useCallback(async () => {
    if (asrEngineStatus?.installing) return;
    try {
      const next = await api.installAsr({ model_name: 'sensevoice-small' });
      prevInstallingAsrRef.current = next.installing;
      setAsrEngineStatus(next);
      if (next.ready) {
        void fetchLiveStatus();
        showToast('本地离线听课引擎已就绪', 'success');
      } else {
        showToast('正在后台安装 230MB 本地离线听课引擎…', 'info');
      }
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '启动离线听课引擎安装失败'), 'error');
    }
  }, [asrEngineStatus?.installing, fetchLiveStatus, showToast]);

  const handleCancelAsrEngine = useCallback(async () => {
    try {
      const next = await api.cancelAsrInstall();
      prevInstallingAsrRef.current = next.installing;
      setAsrEngineStatus(next);
      showToast('已请求取消安装，正在清理临时文件', 'info');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '取消安装失败'), 'error');
    }
  }, [showToast]);

  const handleLiveSummarySavedToNote = useCallback(
    (created: ResourceNoteOut) => {
      setNotes((prev) => [created, ...prev]);
      setResources((prev) =>
        prev.map((item) =>
          item.id === created.resource_id
            ? { ...item, note_count: item.note_count + 1 }
            : item,
        ),
      );
      onDataChanged?.();
    },
    [onDataChanged],
  );

  // ---------------- 3. 全局 Ctrl+V 剪贴板粘贴截图 ----------------

  const handleImageBlob = useCallback(
    async (blob: Blob, sourceLabel: string) => {
      setCompressingImage(true);
      try {
        const compressed = await compressImageBlobToJpeg(blob, sourceLabel);
        setAttachedImage(compressed);
        setChatError(null);
        setActiveTab('ai');
        window.setTimeout(() => chatInputRef.current?.focus(), 40);
        showToast(
          `已附带${sourceLabel}（${compressed.width}×${compressed.height} · ${compressed.sizeKb}KB）`,
          'success',
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '处理截图失败，请重新截图后重试',
          'error',
        );
      } finally {
        setCompressingImage(false);
      }
    },
    [showToast],
  );

  useEffect(() => {
    const onWindowPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void handleImageBlob(file, '剪贴板截图');
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [handleImageBlob]);

  const handleFileUploadChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        showToast('仅支持 JPEG / PNG / WebP 图片文件', 'warning');
        return;
      }
      void handleImageBlob(file, '本地图片');
    },
    [handleImageBlob, showToast],
  );

  // ---------------- 4. 顶栏窗口控制交互 ----------------

  const stopBubble = (event: ReactMouseEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  const handleToggleAlwaysOnTop = useCallback(async () => {
    if (!isFramelessDesktop) {
      showToast('置顶图钉仅在桌面客户端下生效', 'info');
      return;
    }
    const nextEnabled = !alwaysOnTop;
    const state = await setAlwaysOnTop(nextEnabled);
    showToast(state.always_on_top ? '已开启窗口置顶' : '已取消窗口置顶', 'info');
  }, [alwaysOnTop, isFramelessDesktop, setAlwaysOnTop, showToast]);

  const handleToggleDockSide = useCallback(async () => {
    const nextSide: DockSide = effectiveSide === 'right' ? 'left' : 'right';
    if (isDocked && canDock) {
      const state = await enterDockMode({
        width: 380,
        side: nextSide,
        alwaysOnTop,
      });
      if (state.docked) {
        showToast(state.dock_side === 'left' ? '已切换至屏幕左侧贴边' : '已切换至屏幕右侧贴边', 'info');
      } else {
        showToast('切换贴边方向未生效，请重试', 'warning');
      }
      return;
    }
    onPreviewSideChange?.(nextSide);
  }, [alwaysOnTop, canDock, effectiveSide, enterDockMode, isDocked, onPreviewSideChange, showToast]);

  const handleConfirmEndFocus = useCallback(async () => {
    if (!activeSession || endingFocus) return;
    const settled = await onEndFocus(activeSession.id, true);
    setConfirmingEnd(false);
    if (settled) {
      showToast(`专注已结算：本次实记 ${settled.actual_mins} 分钟`, 'success');
    }
  }, [activeSession, endingFocus, onEndFocus, showToast]);

  // ---------------- 5. 速记页签动作 ----------------

  const handleCapturePurifyUrl = useCallback(async () => {
    if (!canPurifyWindow || capturingUrl) return;
    setCapturingUrl(true);
    try {
      const fresh = await getPurifyWindowState();
      setPurifyState(fresh);
      if (!fresh.open || !fresh.url) {
        showToast('当前没有打开的净化学习窗', 'info');
        return;
      }
      const shortLabel = buildShortWebAnchorLabel(fresh.url, fresh.title);
      setCapturedUrl(fresh.url);
      setCapturedAnchorLabel(shortLabel);
      noteInputRef.current?.focus();
      showToast('已抓取净化窗最新网址，输入速记后按 Ctrl+Enter 保存', 'success');
    } finally {
      setCapturingUrl(false);
    }
  }, [canPurifyWindow, capturingUrl, getPurifyWindowState, showToast]);

  const handleCreateQuickNote = useCallback(async () => {
    if (!selectedResource) {
      showToast('请先选择一份学习资料', 'warning');
      return;
    }
    const trimmed = noteContent.trim();
    if (!trimmed) {
      showToast('请先输入速记内容再保存', 'warning');
      noteInputRef.current?.focus();
      return;
    }

    setSavingNote(true);
    try {
      const hasUrl = Boolean(capturedUrl.trim());
      const anchorType: NoteAnchorType =
        hasUrl || selectedResource.resource_type === 'web' ? 'web' : 'general';
      const anchorLabel =
        capturedAnchorLabel.trim() ||
        (selectedResource.resource_type === 'web'
          ? buildShortWebAnchorLabel(selectedResource.source_path, selectedResource.title)
          : '贴边速记');

      const created = await api.createResourceNote(selectedResource.id, {
        content: trimmed,
        anchor_type: anchorType,
        anchor_value: 0,
        anchor_label: anchorLabel.slice(0, 60),
        quote_text: capturedUrl.trim(),
      });

      setNotes((prev) => [created, ...prev]);
      setResources((prev) =>
        prev.map((item) =>
          item.id === selectedResource.id
            ? { ...item, note_count: item.note_count + 1 }
            : item,
        ),
      );
      setNoteContent('');
      setCapturedUrl('');
      setCapturedAnchorLabel('');
      onDataChanged?.();
      showToast('速记已保存至本地数据库', 'success');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '保存速记失败，请稍后重试'), 'error');
    } finally {
      setSavingNote(false);
    }
  }, [capturedAnchorLabel, capturedUrl, noteContent, onDataChanged, selectedResource, showToast]);

  const handleDeleteQuickNote = useCallback(
    async (noteId: number) => {
      try {
        await api.deleteResourceNote(noteId);
        setNotes((prev) => prev.filter((item) => item.id !== noteId));
        if (selectedResourceId != null) {
          setResources((prev) =>
            prev.map((item) =>
              item.id === selectedResourceId
                ? { ...item, note_count: Math.max(0, item.note_count - 1) }
                : item,
            ),
          );
        }
        setConfirmDeleteNoteId(null);
        showToast('已删除该条速记', 'info');
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '删除速记失败'), 'error');
      }
    },
    [selectedResourceId, showToast],
  );

  // ---------------- 6. 伴学 AI 页签动作 ----------------

  const isLlmOff = llmHealth?.status === 'off';

  const handleSendChat = useCallback(
    async (rawText: string, forceTextOnly = false) => {
      const trimmed = rawText.trim();
      if (!trimmed || sendingChat) return;

      if (isLlmOff) {
        showToast('当前未配置大模型，请先点击「去配置」设置 API', 'warning');
        return;
      }

      const imageToSend = forceTextOnly ? null : attachedImage;
      const goalIdNum = selectedGoalId ? Number(selectedGoalId) : null;

      const hasBundleSkill = activeGoalSkills.some((item) => item.skill.is_bundle);
      const historyLimit = hasBundleSkill ? 8 : 6;
      const historyCharLimit = hasBundleSkill ? 1800 : 600;
      const historyPayload: AiChatMessageIn[] = chatMessages
        .slice(-historyLimit)
        .map((m) => ({
          role: m.role,
          content: m.content.slice(0, historyCharLimit),
        }));

      const userMsg: DockChatMessage = {
        id: `du-${Date.now()}`,
        role: 'user',
        content: trimmed,
        imageThumb: imageToSend?.dataUrl,
      };

      setChatMessages((prev) => [...prev, userMsg]);
      setChatInput('');
      setDockCmdMenuOpen(false);
      setDockSlashDismissed(false);
      setChatError(null);
      if (imageToSend) {
        setAttachedImage(null);
      }
      setSendingChat(true);

      try {
        const res = await api.aiChat({
          goal_id: goalIdNum,
          message: trimmed,
          history: historyPayload,
          image_data_url: imageToSend ? imageToSend.dataUrl : null,
          thinking_effort: thinkingEffort,
        });

        const assistantMsg: DockChatMessage = {
          id: `da-${Date.now()}`,
          role: 'assistant',
          content: res.reply,
          contextUsed: res.context_used,
          activeCommand: res.active_command || undefined,
          skillReferencesUsed:
            res.skill_references_used && res.skill_references_used.length > 0
              ? res.skill_references_used
              : undefined,
          totalTokens: res.total_tokens,
          latencyMs: res.latency_ms,
        };
        setChatMessages((prev) => [...prev, assistantMsg]);
      } catch (error) {
        const detail = getFriendlyErrorMessage(error, '伴学 AI 暂时未能响应，请稍后重试');
        setChatError({
          message: detail,
          isVisionError: isVisionUnsupportedError(error),
          lastMessage: trimmed,
        });
      } finally {
        setSendingChat(false);
        void refreshLlmHealth();
      }
    },
    [
      activeGoalSkills,
      attachedImage,
      chatMessages,
      isLlmOff,
      refreshLlmHealth,
      selectedGoalId,
      sendingChat,
      showToast,
      thinkingEffort,
    ],
  );

  const handleSaveAiReplyToNote = useCallback(
    async (msg: DockChatMessage) => {
      if (savingMsgId) return;
      if (!selectedResource) {
        showToast('请先在「速记」页签选择一份资料，或展开大窗添加资料', 'warning');
        return;
      }
      setSavingMsgId(msg.id);
      try {
        const created = await api.createResourceNote(selectedResource.id, {
          content: msg.content.slice(0, 2900),
          anchor_type: selectedResource.resource_type === 'web' ? 'web' : 'general',
          anchor_value: 0,
          anchor_label: '伴学AI摘录',
          quote_text: msg.contextUsed ? `贴边伴学 AI（${msg.contextUsed}）`.slice(0, 950) : '贴边伴学 AI',
        });
        setChatMessages((prev) =>
          prev.map((item) => (item.id === msg.id ? { ...item, savedToNote: true } : item)),
        );
        setNotes((prev) => [created, ...prev]);
        setResources((prev) =>
          prev.map((item) =>
            item.id === selectedResource.id
              ? { ...item, note_count: item.note_count + 1 }
              : item,
          ),
        );
        onDataChanged?.();
        showToast(`已存为「${selectedResource.title}」的资料笔记`, 'success');
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '存入资料笔记失败'), 'error');
      } finally {
        setSavingMsgId(null);
      }
    },
    [onDataChanged, savingMsgId, selectedResource, showToast],
  );

  const handleGoAddResource = useCallback(() => {
    setActiveModuleId('cabin');
    onExitDock();
  }, [onExitDock, setActiveModuleId]);

  const handleOpenQuoteUrl = useCallback(
    async (url: string) => {
      if (canPurifyWindow) {
        const res = await openPurifyWindow({
          url,
          title: selectedResource?.title || '网页笔记回看',
          purifyCss: selectedResource?.purify_css || '',
          resourceId: selectedResource?.id ?? null,
          alignWithDock: false,
        });
        if (!res.ok && res.error) {
          showToast(res.error, 'error');
        }
        return;
      }
      try {
        await navigator.clipboard.writeText(url);
        showToast('已复制该条笔记网址', 'success');
      } catch {
        showToast('无法自动复制，请手动选择网址文本', 'info');
      }
    },
    [canPurifyWindow, openPurifyWindow, selectedResource, showToast],
  );

  return (
    <div className="dock-shell" role="region" aria-label="贴边伴学条">
      {/* ==================== 1. 顶部原生拖动控制栏 ==================== */}
      <header
        className={`dock-topbar surface-glass ${isFramelessDesktop ? 'pywebview-drag-region' : ''}`}
        {...dragHandlers}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            <Compass className="h-3.5 w-3.5" strokeWidth={2.1} />
          </span>
          <span
            className="dock-topbar-title truncate text-[length:var(--font-size-sm)] font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            贴边伴学
          </span>
          {previewMode && !isDocked && (
            <span
              className="shrink-0 px-1.5 py-0.2 text-[10px] font-medium"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              预览
            </span>
          )}
        </div>

        <div
          data-no-drag="true"
          onMouseDown={stopBubble}
          className="flex shrink-0 items-center gap-0.5"
        >
          {/* 重播贴边伴学引导 */}
          <button
            type="button"
            data-no-drag="true"
            onClick={() => startTour('dock')}
            title="查看贴边伴学引导"
            aria-label="查看贴边伴学引导"
            className="dock-icon-btn"
          >
            <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.9} />
          </button>

          {/* 置顶图钉开关 */}
          <button
            type="button"
            data-no-drag="true"
            onClick={() => void handleToggleAlwaysOnTop()}
            title={alwaysOnTop ? '取消窗口置顶' : '窗口置顶（始终浮在网课上方）'}
            aria-label={alwaysOnTop ? '取消窗口置顶' : '开启窗口置顶'}
            aria-pressed={alwaysOnTop}
            className={`dock-icon-btn ${alwaysOnTop ? 'dock-icon-btn--active' : ''}`}
          >
            {alwaysOnTop ? (
              <Pin className="h-3.5 w-3.5" strokeWidth={2.1} />
            ) : (
              <PinOff className="h-3.5 w-3.5" strokeWidth={1.9} />
            )}
          </button>

          {/* 左右贴边切换 */}
          <button
            type="button"
            data-no-drag="true"
            onClick={() => void handleToggleDockSide()}
            title={effectiveSide === 'right' ? '切换到屏幕左侧贴边' : '切换到屏幕右侧贴边'}
            aria-label={effectiveSide === 'right' ? '切换到左侧贴边' : '切换到右侧贴边'}
            className="dock-icon-btn"
          >
            {effectiveSide === 'right' ? (
              <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.9} />
            ) : (
              <PanelRight className="h-3.5 w-3.5" strokeWidth={1.9} />
            )}
          </button>

          {/* 展开大窗还原按钮 */}
          <button
            type="button"
            data-no-drag="true"
            onClick={onExitDock}
            title="展开恢复主窗口"
            aria-label="展开恢复主窗口"
            className="dock-pill-btn ml-0.5 px-2 py-1 text-[11px]"
          >
            <Maximize2 className="h-3 w-3" strokeWidth={2} />
            <span>展开大窗</span>
          </button>

          {/* 仅桌面壳渲染最小化 / 关闭按钮（严格遵守零双按钮铁律） */}
          {isFramelessDesktop && (
            <>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px shrink-0"
                style={{ backgroundColor: 'var(--border-default)' }}
              />
              <button
                type="button"
                data-no-drag="true"
                onClick={() => void minimize()}
                title="最小化"
                aria-label="最小化窗口"
                className="dock-icon-btn"
              >
                <Minus className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
              <button
                type="button"
                data-no-drag="true"
                onClick={() => void close()}
                title="关闭"
                aria-label="关闭窗口"
                className="dock-icon-btn dock-icon-btn--close"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </>
          )}
        </div>
      </header>

      {/* ==================== 2. 权威迷你专注条（红线 T-06） ==================== */}
      <section
        data-tour="dock-focus-bar"
        aria-label="迷你专注计时条"
        className={`dock-focus-bar ${activeSession ? 'dock-focus-bar--active' : ''}`}
      >
        {!activeSession ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Timer
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2}
              />
              <span
                className="truncate text-[length:var(--font-size-xs)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                伴学专注
              </span>
              <span
                className="shrink-0 font-mono text-[10.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                今日 {homeSummary?.today_focus_mins ?? 0}m
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={startingFocus}
                onClick={() => onStartFocus(25)}
                className="dock-pill-btn dock-pill-btn--accent-soft"
                title="一键开启 25 分钟番茄专注"
              >
                <Play className="h-2.5 w-2.5 fill-current" strokeWidth={2} />
                <span>25m</span>
              </button>
              <button
                type="button"
                disabled={startingFocus}
                onClick={() => onStartFocus(45)}
                className="dock-pill-btn dock-pill-btn--primary"
                title="一键开启 45 分钟深度专注"
              >
                <Play className="h-2.5 w-2.5 fill-current" strokeWidth={2} />
                <span>45m</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
                  <span
                    className="animate-breathe absolute inset-0 rounded-full"
                    style={{
                      backgroundColor: 'var(--status-on)',
                      opacity: 0.36,
                      transform: 'scale(1.65)',
                    }}
                  />
                  <span
                    className="relative h-2 w-2 rounded-full"
                    style={{ backgroundColor: 'var(--status-on)' }}
                  />
                </span>
                <span
                  className="font-mono text-[15px] font-bold leading-none tracking-tight"
                  style={{ color: 'var(--status-on)' }}
                >
                  {displayClock}
                </span>
                <span
                  className="truncate text-[10.5px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {isOvertime
                    ? `心流正计时 · 共 ${Math.floor(elapsedSec / 60)}m`
                    : `已专注 ${Math.floor(elapsedSec / 60)}m / ${activeSession.planned_mins}m`}
                </span>
              </div>

              {!confirmingEnd && (
                <button
                  type="button"
                  disabled={endingFocus}
                  onClick={() => setConfirmingEnd(true)}
                  className="dock-pill-btn"
                  style={{
                    borderColor: 'var(--status-on-border)',
                    color: 'var(--status-on)',
                  }}
                >
                  <Square className="h-2.5 w-2.5 fill-current" strokeWidth={2} />
                  <span>结束结算</span>
                </button>
              )}
            </div>

            {confirmingEnd && (
              <div
                className="dock-reveal flex items-center justify-between gap-2 px-2 py-1 text-[11px]"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--status-on-border)',
                }}
              >
                <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                  确认结算本轮专注？
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={endingFocus}
                    onClick={() => setConfirmingEnd(false)}
                    className="dock-pill-btn px-2 py-0.5 text-[10.5px]"
                  >
                    继续
                  </button>
                  <button
                    type="button"
                    disabled={endingFocus}
                    onClick={() => void handleConfirmEndFocus()}
                    className="dock-pill-btn dock-pill-btn--success px-2 py-0.5 text-[10.5px]"
                  >
                    <span>{endingFocus ? '结算中…' : '确认结算'}</span>
                  </button>
                </div>
              </div>
            )}

            <div className="dock-focus-progress" aria-hidden="true">
              <div
                className="dock-focus-progress-fill"
                style={{ width: `${focusProgressPct}%` }}
              />
            </div>
          </>
        )}
      </section>

      {/* ==================== 2B. 34px 低调单行「伴学联动条」（外部并排 + 实时听课） ==================== */}
      <section
        ref={linkWrapperRef}
        aria-label="伴学联动条"
        className="dock-link-wrapper"
      >
        <div className="dock-link-bar">
          {/* 左半区：通用外部软件无感并排（100% 扫描当前桌面窗口，绝不写死软件名） */}
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <div
              data-tour="dock-link-window"
              className="inline-flex min-w-0 max-w-full items-center gap-1"
            >
              {!boundWindow ? (
                <button
                  type="button"
                  onClick={handleToggleWindowPicker}
                  title={
                    canSnapExternalWindow
                      ? '扫描当前电脑正在运行的全部软件并一键左右无感并排'
                      : '窗口并排与抓窗仅在桌面客户端可用'
                  }
                  aria-expanded={windowPickerOpen}
                  className={`dock-link-btn ${windowPickerOpen ? 'dock-link-btn--active' : ''}`}
                >
                  <Columns2 className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span className="truncate">连接左侧软件</span>
                </button>
              ) : (
                <>
                  <span
                    className="dock-bound-pill"
                    title={`已并排外部窗口：${boundWindow.title}`}
                  >
                    <AppWindow className="h-3 w-3 shrink-0" strokeWidth={2} />
                    <span className="truncate">
                      已并排：{compactWindowLabel(boundWindow.title, boundWindow.processName)}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={snappingHwnd !== null}
                    onClick={() => void handleRealignBoundWindow()}
                    title="重新对齐左侧外部软件与伴学条的并排位置"
                    aria-label="重新对齐外部软件"
                    className="dock-mini-icon-btn"
                  >
                    <Columns2
                      className={`h-3 w-3 ${snappingHwnd === boundWindow.hwnd ? 'animate-pulse' : ''}`}
                      strokeWidth={2}
                    />
                  </button>
                  <button
                    type="button"
                    onClick={handleUnbindExternalWindow}
                    title="解除绑定（不会关闭外部软件）"
                    aria-label="解除外部软件绑定"
                    className="dock-mini-icon-btn"
                  >
                    <Unlink className="h-3 w-3" strokeWidth={2} />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* 右半区：WASAPI 系统声音实时听课（本机 0 元转写） */}
          <div data-tour="dock-live-asr" className="flex shrink-0 items-center gap-1">
            {liveStatus.recording ? (
              <>
                <span
                  className="inline-flex items-center gap-1.5 px-1.5 font-mono text-[10.5px] font-semibold"
                  style={{ color: 'var(--status-bad)' }}
                  title={
                    liveStatus.device_name
                      ? `正在听写系统声音：${liveStatus.device_name}`
                      : '正在本机离线听写系统声音'
                  }
                >
                  <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
                    <span
                      className="animate-breathe absolute inset-0 rounded-full"
                      style={{
                        backgroundColor: 'var(--status-bad)',
                        opacity: 0.4,
                        transform: 'scale(1.6)',
                      }}
                    />
                    <span
                      className="relative h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: 'var(--status-bad)' }}
                    />
                  </span>
                  <span>
                    {formatSeconds(liveStatus.elapsed_sec)} · {liveStatus.segment_count}句
                  </span>
                </span>
                <button
                  type="button"
                  disabled={liveActionBusy}
                  onClick={() => void handleStopLiveAsr()}
                  title="停止实时听课并保存当前已听写内容"
                  className="dock-link-btn dock-link-btn--danger-soft px-2"
                >
                  <Square className="h-2.5 w-2.5 shrink-0 fill-current" strokeWidth={2} />
                  <span>停止</span>
                </button>
              </>
            ) : liveStatus.segment_count > 0 ? (
              <>
                <button
                  type="button"
                  disabled={liveActionBusy}
                  onClick={() => void handleStartLiveAsr()}
                  title="接着本节继续实时听课（自动顺延时间轴）"
                  className="dock-link-btn px-1.5"
                >
                  <Play className="h-2.5 w-2.5 shrink-0 fill-current" strokeWidth={2} />
                  <span>继续</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClearLive(false);
                    setLiveSummaryOpen(true);
                  }}
                  title={`基于已听写的 ${liveStatus.segment_count} 句一键生成学霸复盘讲义`}
                  className="dock-pill-btn dock-pill-btn--primary h-[24px] px-2 text-[11px]"
                >
                  <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>收工复盘</span>
                </button>
                <button
                  type="button"
                  disabled={liveActionBusy || liveStatus.recording}
                  onClick={() => setConfirmClearLive((prev) => !prev)}
                  title="清空本节听写逐字稿"
                  aria-label="清空本节听写逐字稿"
                  className="dock-mini-icon-btn"
                >
                  <Trash2 className="h-3 w-3" strokeWidth={2} />
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={liveActionBusy}
                onClick={() => void handleStartLiveAsr()}
                title="本机 0 元监听系统输出声音并离线实时听写（绝不录麦克风）"
                className={`dock-link-btn ${
                  liveSetupOpen || liveStatus.installing_audio || asrEngineStatus?.installing
                    ? 'dock-link-btn--active'
                    : ''
                }`}
              >
                {liveStatus.installing_audio || asrEngineStatus?.installing ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" strokeWidth={2} />
                ) : (
                  <Headphones className="h-3 w-3 shrink-0" strokeWidth={2} />
                )}
                <span>
                  {liveStatus.installing_audio || asrEngineStatus?.installing
                    ? '安装中…'
                    : '实时听课'}
                </span>
              </button>
            )}
          </div>
        </div>

        {/* 录制态：极细单行滚动实时字幕条（仅 1 行截断，绝不占空间）；引导演示态纯内存展示 1 行示例心跳字幕 */}
        {liveStatus.recording ? (
          <div data-tour-demo="dock-live-subtitle" className="dock-live-subtitle dock-reveal">
            <Radio
              className="h-3 w-3 shrink-0"
              style={{ color: 'var(--status-bad)' }}
              strokeWidth={2}
            />
            {liveStatus.recent_segments.length > 0 ? (
              (() => {
                const latest =
                  liveStatus.recent_segments[liveStatus.recent_segments.length - 1];
                const displayLine = `[${latest.label || formatSeconds(latest.start)}] ${latest.text}`;
                return (
                  <span className="min-w-0 flex-1 truncate" title={displayLine}>
                    <span
                      className="mr-1 font-mono text-[10px]"
                      style={{ color: 'var(--accent)' }}
                    >
                      [{latest.label || formatSeconds(latest.start)}]
                    </span>
                    {latest.text}
                  </span>
                );
              })()
            ) : (
              <span
                className="min-w-0 flex-1 truncate"
                style={{ color: 'var(--text-muted)' }}
              >
                正在聆听系统声音（不录麦克风），等待老师开口…
              </span>
            )}
          </div>
        ) : showDemoSubtitle ? (
          <div
            data-tour-demo="dock-live-subtitle"
            className="dock-live-subtitle dock-reveal"
            style={{
              backgroundColor: 'var(--accent-soft)',
              borderTopColor: 'var(--accent-border)',
            }}
          >
            <Radio
              className="h-3 w-3 shrink-0"
              style={{ color: 'var(--accent)' }}
              strokeWidth={2}
            />
            <span
              className="min-w-0 flex-1 truncate"
              title="演示 · 04:12 基期量等于现期量除以一加增长率，选项差距大时可直接截位直除…"
            >
              <span
                className="mr-1 font-mono text-[10px] font-semibold"
                style={{ color: 'var(--accent)' }}
              >
                演示 · 04:12
              </span>
              基期量等于现期量除以一加增长率，选项差距大时可直接截位直除…
            </span>
          </div>
        ) : null}

        {/* 清空本节逐字稿轻量二次确认条（防误点清空一小时笔记） */}
        {confirmClearLive && !liveStatus.recording && liveStatus.segment_count > 0 && (
          <div
            className="dock-reveal flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
            style={{
              borderTop: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--status-bad-soft)',
            }}
          >
            <span className="truncate" style={{ color: 'var(--text-primary)' }}>
              确认清空已听写的 {liveStatus.segment_count} 句逐字稿？
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={liveActionBusy}
                onClick={() => setConfirmClearLive(false)}
                className="dock-pill-btn px-2 py-0.5 text-[10.5px]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={liveActionBusy}
                onClick={() => void handleClearLiveAsr()}
                className="dock-pill-btn dock-link-btn--danger-soft px-2 py-0.5 text-[10.5px]"
              >
                确认清空
              </button>
            </div>
          </div>
        )}

        {/* 极简内联安装引导卡片（缺 230MB 引擎或 98KB 音频模块时渐进展开，装好自动转绿可点） */}
        {liveSetupOpen && !liveStatus.recording && (
          <div className="dock-live-setup dock-reveal">
            <div className="flex items-center justify-between gap-2">
              <span
                className="inline-flex items-center gap-1 text-[11px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                <Headphones className="h-3 w-3" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                <span>实时听课本机 0 元环境检查</span>
              </span>
              <button
                type="button"
                onClick={() => setLiveSetupOpen(false)}
                aria-label="收起安装引导"
                className="dock-mini-icon-btn"
              >
                <X className="h-3 w-3" strokeWidth={2} />
              </button>
            </div>

            {/* 依赖 1：230MB SenseVoice 离线语音引擎 */}
            <div
              className="flex flex-col gap-1.5 px-2 py-1.5 text-[11px]"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: liveStatus.asr_engine_ready
                  ? 'var(--status-on-soft)'
                  : 'var(--bg-surface-elevated)',
                border: `1px solid ${
                  liveStatus.asr_engine_ready ? 'var(--status-on-border)' : 'var(--border-subtle)'
                }`,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {liveStatus.asr_engine_ready ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--status-on)' }}
                      strokeWidth={2}
                    />
                  ) : (
                    <Download
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                  )}
                  <span className="truncate font-medium">
                    离线语音引擎（230MB SenseVoice）
                  </span>
                </div>

                {liveStatus.asr_engine_ready ? (
                  <span
                    className="shrink-0 text-[10.5px] font-semibold"
                    style={{ color: 'var(--status-on)' }}
                  >
                    已就绪
                  </span>
                ) : asrEngineStatus?.installing ? (
                  <button
                    type="button"
                    onClick={() => void handleCancelAsrEngine()}
                    className="dock-link-btn px-1.5 text-[10px]"
                  >
                    取消
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleInstallAsrEngine()}
                    className="dock-pill-btn dock-pill-btn--accent-soft px-2 py-0.5 text-[10.5px]"
                  >
                    一键安装
                  </button>
                )}
              </div>

              {asrEngineStatus?.installing && (
                <div className="flex flex-col gap-1">
                  <div
                    className="flex items-center justify-between font-mono text-[10px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <span className="truncate">
                      {asrEngineStatus.stage === 'downloading_model'
                        ? `下载模型 ${asrEngineStatus.downloaded_mb.toFixed(0)}/${asrEngineStatus.total_mb.toFixed(0)}MB`
                        : '安装本地语音组件中…'}
                    </span>
                    <span className="shrink-0">{asrEngineStatus.progress_pct}%</span>
                  </div>
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--border-subtle)' }}
                  >
                    <div
                      className="h-full transition-all"
                      style={{
                        width: `${Math.max(4, Math.min(100, asrEngineStatus.progress_pct))}%`,
                        backgroundColor: 'var(--accent)',
                      }}
                    />
                  </div>
                </div>
              )}

              {!liveStatus.asr_engine_ready &&
                !asrEngineStatus?.installing &&
                asrEngineStatus?.error && (
                  <p
                    className="m-0 break-words text-[10.5px]"
                    style={{ color: 'var(--status-bad)' }}
                  >
                    {asrEngineStatus.error}
                  </p>
                )}
            </div>

            {/* 依赖 2：98KB PyAudioWPatch 系统声音采集模块 */}
            <div
              className="flex flex-col gap-1 px-2 py-1.5 text-[11px]"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: liveStatus.audio_pkg_installed
                  ? 'var(--status-on-soft)'
                  : 'var(--bg-surface-elevated)',
                border: `1px solid ${
                  liveStatus.audio_pkg_installed
                    ? 'var(--status-on-border)'
                    : 'var(--border-subtle)'
                }`,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {liveStatus.audio_pkg_installed ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--status-on)' }}
                      strokeWidth={2}
                    />
                  ) : liveStatus.installing_audio ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                  ) : (
                    <Download
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                  )}
                  <span className="truncate font-medium">
                    系统声音采集（98KB 音频模块）
                  </span>
                </div>

                {liveStatus.audio_pkg_installed ? (
                  <span
                    className="shrink-0 text-[10.5px] font-semibold"
                    style={{ color: 'var(--status-on)' }}
                  >
                    已就绪
                  </span>
                ) : liveStatus.installing_audio ? (
                  <span
                    className="shrink-0 text-[10.5px]"
                    style={{ color: 'var(--accent)' }}
                  >
                    安装中…
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleInstallLiveAudio()}
                    className="dock-pill-btn dock-pill-btn--accent-soft px-2 py-0.5 text-[10.5px]"
                  >
                    一键安装
                  </button>
                )}
              </div>

              {!liveStatus.audio_pkg_installed &&
                !liveStatus.installing_audio &&
                liveStatus.error && (
                  <p
                    className="m-0 break-words text-[10.5px]"
                    style={{ color: 'var(--status-bad)' }}
                  >
                    {liveStatus.error}
                  </p>
                )}
            </div>

            {/* 两者均就绪后自动转绿，直接一键开启实时听课 */}
            {liveStatus.ready && (
              <button
                type="button"
                disabled={liveActionBusy}
                onClick={() => void handleStartLiveAsr()}
                className="dock-pill-btn dock-pill-btn--success w-full py-1"
              >
                <CheckCircle2 className="h-3 w-3 shrink-0" strokeWidth={2} />
                <span>环境已全部就绪 · 立即开始实时听课</span>
              </button>
            )}
          </div>
        )}

        {/* 通用外部软件扫描选择浮层（紧凑不溢出） */}
        {windowPickerOpen && (
          <div
            role="dialog"
            aria-label="选择要并排的外部软件窗口"
            className="dock-window-popover dock-reveal"
          >
            <div
              className="flex shrink-0 items-center justify-between gap-2 px-2.5 py-2"
              style={{
                borderBottom: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface-subtle)',
              }}
            >
              <span className="truncate text-[11px] font-semibold">
                选择外部软件一键并排（{externalWindows.length}）
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={loadingWindows}
                  onClick={() => void refreshExternalWindows()}
                  title="重新扫描当前桌面窗口"
                  aria-label="刷新外部窗口列表"
                  className="dock-mini-icon-btn"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${loadingWindows ? 'animate-spin' : ''}`}
                    strokeWidth={2}
                  />
                </button>
                <button
                  type="button"
                  onClick={() => setWindowPickerOpen(false)}
                  aria-label="关闭窗口列表"
                  className="dock-mini-icon-btn"
                >
                  <X className="h-3 w-3" strokeWidth={2} />
                </button>
              </div>
            </div>

            {snapError && (
              <div
                role="alert"
                className="flex items-start gap-1.5 px-2.5 py-2 text-[10.5px]"
                style={{
                  borderBottom: '1px solid var(--status-bad-border)',
                  backgroundColor: 'var(--status-bad-soft)',
                  color: 'var(--text-primary)',
                }}
              >
                <AlertCircle
                  className="mt-0.5 h-3 w-3 shrink-0"
                  style={{ color: 'var(--status-bad)' }}
                  strokeWidth={2}
                />
                <span className="min-w-0 flex-1 break-words leading-snug">{snapError}</span>
              </div>
            )}

            <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto overflow-x-hidden p-1.5">
              {loadingWindows ? (
                <div
                  className="flex items-center justify-center gap-1.5 py-5 text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                  <span>正在扫描运行中的桌面窗口…</span>
                </div>
              ) : externalWindows.length === 0 ? (
                <div
                  className="px-2 py-5 text-center text-[11px] leading-relaxed"
                  style={{ color: 'var(--text-muted)' }}
                >
                  未扫描到可并排的外部窗口，请先打开网课或阅读软件后点击刷新。
                </div>
              ) : (
                externalWindows.map((win) => (
                  <button
                    key={`${win.hwnd}-${win.pid}`}
                    type="button"
                    disabled={snappingHwnd !== null}
                    onClick={() => void handleSelectExternalWindow(win)}
                    className="dock-window-item"
                    title={win.title}
                  >
                    <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium">
                      {win.title}
                    </span>
                    {win.process_name && (
                      <span
                        className="shrink-0 px-1.5 py-0.2 font-mono text-[10px]"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {win.process_name}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </section>

      {/* ==================== 3. 紧凑双页签：「速记」|「伴学 AI」 ==================== */}
      <div role="tablist" aria-label="伴学条功能切换" className="dock-tab-bar">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'notes'}
          onClick={() => setActiveTab('notes')}
          className={`dock-tab-btn ${activeTab === 'notes' ? 'dock-tab-btn--active' : ''}`}
        >
          <NotebookPen className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          <span>速记</span>
          {selectedResource && (
            <span
              className="rounded-full px-1.5 py-0.2 font-mono text-[10px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {notes.length}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ai'}
          onClick={() => setActiveTab('ai')}
          className={`dock-tab-btn ${activeTab === 'ai' ? 'dock-tab-btn--active' : ''}`}
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          <span>伴学 AI</span>
          {attachedImage && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
              title="已附带待提问截图"
            />
          )}
        </button>
      </div>

      {/* ==================== 4A. 速记页签（常驻挂载不丢草稿） ==================== */}
      <div
        role="tabpanel"
        aria-hidden={activeTab !== 'notes'}
        className={activeTab === 'notes' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
      >
        {/* 资料选择器 + 净化窗网址探测条 */}
        <div
          className="flex flex-col gap-2 p-2.5"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface-subtle)',
          }}
        >
          <div className="flex items-center gap-1.5">
            <select
              aria-label="选择速记所属学习资料"
              value={selectedResourceId != null ? String(selectedResourceId) : ''}
              onChange={(e) => {
                const nextId = e.target.value ? Number(e.target.value) : null;
                userPickedResourceRef.current = true;
                setSelectedResourceId(nextId);
              }}
              disabled={loadingResources || resources.length === 0}
              className="dock-control flex-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium"
            >
              {resources.length === 0 ? (
                <option value="">暂无已登记的学习资料</option>
              ) : (
                resources.map((item) => (
                  <option key={item.id} value={String(item.id)}>
                    [{RESOURCE_TYPE_PREFIX[item.resource_type]}] {item.title}
                  </option>
                ))
              )}
            </select>

            <button
              type="button"
              onClick={() => {
                void fetchResourcesAndGoals();
                void probePurifyWindow();
              }}
              title="刷新资料列表并探测净化学习窗状态"
              aria-label="刷新资料列表"
              className="dock-icon-btn h-[30px] w-[30px]"
              style={{
                backgroundColor: 'var(--bg-surface-elevated)',
                borderColor: 'var(--border-default)',
              }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingResources ? 'animate-spin' : ''}`}
                strokeWidth={2}
              />
            </button>
          </div>

          {/* 净化窗运行中：一键抓取当前最新集数/网址 */}
          {purifyState.open && (
            <div
              className="dock-reveal flex items-center justify-between gap-2 px-2 py-1.5"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-on-soft)',
                border: '1px solid var(--status-on-border)',
              }}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className="animate-breathe h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--status-on)' }}
                />
                <span
                  className="truncate font-mono text-[10.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                  title={purifyState.url}
                >
                  {formatCompactUrl(purifyState.url)}
                </span>
              </div>
              <button
                type="button"
                disabled={capturingUrl}
                onClick={() => void handleCapturePurifyUrl()}
                className="dock-pill-btn dock-pill-btn--accent-soft px-2 py-0.5 text-[10.5px]"
                title="抓取净化学习窗当前所在页面的最新网址作为笔记锚点与摘录"
              >
                <Link2 className="h-3 w-3" strokeWidth={2} />
                <span>{capturingUrl ? '抓取中…' : '抓取当前网页'}</span>
              </button>
            </div>
          )}

          {/* 极速笔记输入区 */}
          {resources.length === 0 && !loadingResources ? (
            <div className="flex flex-col items-center gap-2 py-3 text-center">
              <p className="m-0 text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-secondary)' }}>
                还没有可归档速记的学习资料
              </p>
              <button
                type="button"
                onClick={handleGoAddResource}
                className="dock-pill-btn dock-pill-btn--primary"
              >
                <Plus className="h-3 w-3" strokeWidth={2} />
                <span>展开大窗去学习舱添加资料</span>
              </button>
            </div>
          ) : (
            <>
              {capturedUrl && (
                <div
                  className="flex items-center justify-between gap-1.5 px-2 py-1 text-[11px]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Globe className="h-3 w-3 shrink-0" strokeWidth={2} />
                    <span className="truncate font-medium" title={capturedUrl}>
                      {capturedAnchorLabel || formatCompactUrl(capturedUrl)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setCapturedUrl('');
                      setCapturedAnchorLabel('');
                    }}
                    aria-label="清除已抓取网址"
                    className="shrink-0 cursor-pointer p-0.5 hover:opacity-75"
                    style={{ color: 'var(--accent)' }}
                  >
                    <X className="h-3 w-3" strokeWidth={2} />
                  </button>
                </div>
              )}

              <textarea
                ref={noteInputRef}
                rows={3}
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreateQuickNote();
                  }
                }}
                placeholder="随时记录网课要点、错题思路或灵感…（Ctrl+Enter 极速保存）"
                className="dock-control dock-input-area resize-none px-2.5 py-2 text-[length:var(--font-size-xs)] leading-relaxed"
              />

              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  离线直存本地数据库 · Ctrl+Enter 保存
                </span>
                <button
                  type="button"
                  disabled={savingNote || !selectedResource || !noteContent.trim()}
                  onClick={() => void handleCreateQuickNote()}
                  className="dock-pill-btn dock-pill-btn--primary px-3 py-1"
                >
                  <Plus className="h-3 w-3" strokeWidth={2} />
                  <span>{savingNote ? '保存中…' : '保存速记'}</span>
                </button>
              </div>
            </>
          )}
        </div>

        {/* 最近笔记紧凑列表 */}
        <div className="dock-scroll-area p-2.5">
          {loadingNotes ? (
            <div
              className="flex h-28 items-center justify-center gap-2 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              <span>正在加载最近速记…</span>
            </div>
          ) : notes.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 px-3 py-8 text-center">
              <NotebookPen
                className="h-6 w-6"
                style={{ color: 'var(--text-muted)', opacity: 0.55 }}
                strokeWidth={1.6}
              />
              <p className="m-0 text-[length:var(--font-size-xs)] font-medium">
                当前资料还没有速记
              </p>
              <p className="m-0 text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                看网课或刷题时，在上方随时记下关键结论；如打开了净化学习窗，还能一键抓取当前集网址。
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {notes.map((note) => {
                const isConfirming = confirmDeleteNoteId === note.id;
                const quoteIsLink = isHttpUrl(note.quote_text);
                return (
                  <article key={note.id} className="dock-card dock-reveal flex flex-col gap-1.5 p-2.5">
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className="inline-flex min-w-0 items-center gap-1 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          color: 'var(--accent)',
                        }}
                      >
                        {note.anchor_type === 'web' ? (
                          <Globe className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                        ) : note.anchor_type === 'page' ? (
                          <FileText className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                        ) : note.anchor_type === 'time' ? (
                          <Clock className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                        ) : (
                          <Bookmark className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                        )}
                        <span className="truncate">{note.anchor_label || '贴边速记'}</span>
                      </span>

                      <div className="flex shrink-0 items-center gap-1">
                        {note.created_at && (
                          <span
                            className="font-mono text-[10px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {note.created_at.slice(5, 16)}
                          </span>
                        )}
                        {isConfirming ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleDeleteQuickNote(note.id)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[10px] font-semibold"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--status-bad)',
                                color: 'var(--text-on-accent)',
                              }}
                            >
                              删
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteNoteId(null)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-1 py-0.5 text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              否
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteNoteId(note.id)}
                            title="删除速记"
                            aria-label="删除速记"
                            className="dock-icon-btn h-5 w-5"
                          >
                            <Trash2 className="h-3 w-3" strokeWidth={1.9} />
                          </button>
                        )}
                      </div>
                    </div>

                    <p
                      data-selectable="true"
                      className="dock-note-body m-0 whitespace-pre-wrap break-words text-[length:var(--font-size-xs)] leading-relaxed"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {note.content}
                    </p>

                    {note.quote_text && (
                      <div
                        className="flex items-center justify-between gap-1.5 px-2 py-1 text-[10.5px]"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                          borderLeft: '2.5px solid var(--border-strong)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span
                          data-selectable="true"
                          className="min-w-0 flex-1 truncate"
                          title={note.quote_text}
                        >
                          {note.quote_text}
                        </span>
                        {quoteIsLink && (
                          <button
                            type="button"
                            onClick={() => void handleOpenQuoteUrl(note.quote_text)}
                            title={canPurifyWindow ? '在净化学习窗打开此网址' : '复制网址'}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium hover:underline"
                            style={{ color: 'var(--accent)' }}
                          >
                            {canPurifyWindow ? (
                              <ExternalLink className="h-3 w-3" strokeWidth={2} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={2} />
                            )}
                          </button>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ==================== 4B. 伴学 AI 页签（支持全网外部课软 Ctrl+V 截图直问） ==================== */}
      <div
        role="tabpanel"
        aria-hidden={activeTab !== 'ai'}
        className={activeTab === 'ai' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
      >
        {/* 顶部：目标绑定 + 激活 Skill 提示 + 五档思考强度 */}
        <div
          className="flex flex-col gap-2 p-2.5"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface-subtle)',
          }}
        >
          {isLlmOff && (
            <div
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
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
                <span className="truncate">未配置大模型，配置后即可看图答疑</span>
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

          {/* 目标绑定 */}
          <div className="flex items-center gap-1.5">
            <Target
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--accent)' }}
              strokeWidth={2}
            />
            <select
              aria-label="绑定学习目标以启用专属 Skill"
              value={selectedGoalId}
              onChange={(e) => setSelectedGoalId(e.target.value)}
              className="dock-control flex-1 px-2 py-1 text-[length:var(--font-size-xs)] font-medium"
            >
              <option value="">自由伴学（不绑定特定目标）</option>
              {goals.map((goal) => (
                <option key={goal.id} value={String(goal.id)}>
                  {goal.title}
                </option>
              ))}
            </select>
            {chatMessages.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setChatMessages([]);
                  setChatError(null);
                }}
                title="清空本次伴学对话"
                aria-label="清空本次伴学对话"
                className="dock-icon-btn h-[28px] w-[28px]"
                style={{
                  backgroundColor: 'var(--bg-surface-elevated)',
                  borderColor: 'var(--border-default)',
                }}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
            )}
          </div>

          {/* 激活态 V1.6 Skill 轻徽标 */}
          {activeGoalSkills.length > 0 && (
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
                已启用 Skill：{activeGoalSkills.map((item) => item.skill.name).join('、')}
              </span>
            </div>
          )}

          {/* 五档思考强度迷你切换条 */}
          <div className="flex flex-col gap-1">
            <div
              className="flex items-center justify-between text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span className="inline-flex items-center gap-1">
                <Brain className="h-3 w-3" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                <span>思考强度</span>
              </span>
              <span>支持全网截图 Ctrl+V 直问</span>
            </div>
            <div role="radiogroup" aria-label="思考强度选择" className="dock-effort-grid">
              {DOCK_EFFORT_OPTIONS.map((opt) => {
                const active = thinkingEffort === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={sendingChat}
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
        </div>

        {/* 对话气泡滚动区 */}
        <div className="dock-scroll-area p-2.5">
          {chatMessages.length === 0 ? (
            <div className="flex flex-col gap-2.5 py-2">
              <div
                className="flex flex-col gap-1 p-3 text-center"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px dashed var(--border-default)',
                }}
              >
                <p
                  className="m-0 text-[length:var(--font-size-xs)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  随时截图外部网课，回来直接 Ctrl+V 提问
                </p>
                <p
                  className="m-0 text-[11px] leading-relaxed"
                  style={{ color: 'var(--text-muted)' }}
                >
                  兼容 B站净化窗、粉笔、腾讯课堂、钉钉与本地讲义；粘贴后自动压缩并附带当前目标专属 Skill。
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                {QUICK_AI_PROMPTS.map((promptText) => (
                  <button
                    key={promptText}
                    type="button"
                    disabled={sendingChat}
                    onClick={() => void handleSendChat(promptText)}
                    className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left text-[length:var(--font-size-xs)] font-medium transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-elevated)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <span className="min-w-0 flex-1 leading-snug">{promptText}</span>
                    <Send className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {chatMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`dock-reveal flex flex-col gap-1 ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  {msg.role === 'user' ? (
                    <div
                      className="dock-ai-body max-w-[92%] break-words px-2.5 py-2 text-[length:var(--font-size-xs)]"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--accent)',
                        color: 'var(--text-on-accent)',
                      }}
                    >
                      {msg.imageThumb && (
                        <button
                          type="button"
                          onClick={() =>
                            setLightboxImage({
                              url: msg.imageThumb || '',
                              caption: '提问附带截图',
                            })
                          }
                          className="mb-1.5 block w-full cursor-zoom-in overflow-hidden"
                          style={{ borderRadius: 'var(--radius-xs)' }}
                        >
                          <img
                            src={msg.imageThumb}
                            alt="提问附带截图"
                            className="max-h-24 w-full object-cover"
                          />
                        </button>
                      )}
                      <p className="m-0 whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                    </div>
                  ) : (
                    <div className="dock-card w-full p-2.5">
                      {(msg.activeCommand ||
                        (msg.skillReferencesUsed && msg.skillReferencesUsed.length > 0)) && (
                        <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1">
                          {msg.activeCommand && (
                            <span
                              className="dock-skill-mode-badge"
                              title={`本次启用斜杠命令 /${msg.activeCommand}`}
                            >
                              <Terminal className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                              <span className="truncate">模式 /{msg.activeCommand}</span>
                            </span>
                          )}
                          {msg.skillReferencesUsed && msg.skillReferencesUsed.length > 0 && (
                            <span
                              className="dock-skill-ref-badge"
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
                      )}

                      <div
                        data-selectable="true"
                        className="dock-ai-body whitespace-pre-wrap break-words text-[length:var(--font-size-xs)] leading-relaxed"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {msg.content}
                      </div>

                      <div
                        className="mt-2 flex flex-col gap-1.5 pt-2 text-[10.5px]"
                        style={{
                          borderTop: '1px solid var(--border-subtle)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {msg.contextUsed && (
                          <div
                            className="truncate"
                            title={msg.contextUsed}
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {msg.contextUsed}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-mono">
                            <span className="inline-flex items-center gap-0.5">
                              <Cpu className="h-3 w-3" strokeWidth={2} />
                              <span>{msg.totalTokens ?? 0}</span>
                            </span>
                            <span>
                              {msg.latencyMs !== undefined && msg.latencyMs >= 1000
                                ? `${(msg.latencyMs / 1000).toFixed(1)}s`
                                : `${msg.latencyMs ?? 0}ms`}
                            </span>
                          </div>

                          <button
                            type="button"
                            disabled={msg.savedToNote || savingMsgId === msg.id}
                            onClick={() => void handleSaveAiReplyToNote(msg)}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-75"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              border: `1px solid ${
                                msg.savedToNote
                                  ? 'var(--status-on-border)'
                                  : 'var(--accent-border)'
                              }`,
                              backgroundColor: msg.savedToNote
                                ? 'var(--status-on-soft)'
                                : 'transparent',
                              color: msg.savedToNote ? 'var(--status-on)' : 'var(--accent)',
                            }}
                          >
                            {msg.savedToNote ? (
                              <Check className="h-3 w-3" strokeWidth={2} />
                            ) : (
                              <BookmarkPlus className="h-3 w-3" strokeWidth={2} />
                            )}
                            <span>{msg.savedToNote ? '已存笔记' : '存为当前资料笔记'}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ))}

              {sendingChat && (
                <div
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5 animate-pulse" style={{ color: 'var(--accent)' }} />
                  <span>伴学 AI 正在思考…</span>
                </div>
              )}

              <div ref={chatListEndRef} />
            </div>
          )}

          {/* 错误提示卡片（含纯文本模型看图降级引导） */}
          {chatError && (
            <div
              role="alert"
              className="mt-2.5 flex flex-col gap-2 p-2.5 text-[11px]"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="flex items-start gap-1.5">
                <AlertCircle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--status-bad)' }}
                  strokeWidth={2}
                />
                <p className="m-0 break-words leading-relaxed">{chatError.message}</p>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {chatError.isVisionError && (
                  <>
                    <button
                      type="button"
                      onClick={() => openSettings('llm')}
                      className="dock-pill-btn px-2 py-0.5 text-[10.5px]"
                    >
                      <Settings className="h-3 w-3" strokeWidth={2} />
                      <span>换视觉模型</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const retry = chatError.lastMessage;
                        setAttachedImage(null);
                        setChatError(null);
                        void handleSendChat(retry, true);
                      }}
                      className="dock-pill-btn dock-pill-btn--primary px-2 py-0.5 text-[10.5px]"
                    >
                      <span>纯文本重试</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setChatError(null)}
                  className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[10.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  关闭
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 底部截图预览 + 单行快捷模式按钮 + `/` 联想浮层 + 输入框 */}
        <div
          ref={dockComposerRef}
          className="relative flex flex-col gap-2 p-2.5"
          style={{
            borderTop: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          {/* 380px 贴边窄屏向上弹起的 `/` 命令选单与联想浮层（零横向溢出） */}
          {dockCommandPopoverVisible && (
            <div
              role="listbox"
              aria-label="贴边伴学技能斜杠命令"
              className="dock-slash-popover dock-reveal"
            >
              <div
                className="flex shrink-0 items-center justify-between gap-2 px-2.5 py-1.5"
                style={{
                  borderBottom: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                }}
              >
                <span className="inline-flex min-w-0 items-center gap-1 truncate text-[11px] font-semibold">
                  <Terminal
                    className="h-3 w-3 shrink-0"
                    style={{ color: 'var(--accent)' }}
                    strokeWidth={2}
                  />
                  <span className="truncate">
                    {dockSlashAutoOpen
                      ? `匹配命令 (${dockMatchedCommands.length})`
                      : `技能斜杠命令 (${activeSkillCommands.length})`}
                  </span>
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setDockCmdMenuOpen(false);
                    setDockSlashDismissed(true);
                  }}
                  aria-label="关闭命令列表"
                  className="dock-mini-icon-btn"
                >
                  <X className="h-3 w-3" strokeWidth={2} />
                </button>
              </div>

              <div
                ref={dockSlashListRef}
                className="flex flex-1 flex-col gap-0.5 overflow-y-auto overflow-x-hidden p-1.5"
              >
                {(dockSlashAutoOpen ? dockMatchedCommands : activeSkillCommands).map(
                  (cmd, idx, list) => {
                    const active = idx === Math.min(dockSlashActiveIdx, list.length - 1);
                    return (
                      <button
                        key={cmd.name}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-dock-slash-idx={idx}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setDockSlashActiveIdx(idx)}
                        onClick={() => handlePickDockSlashCommand(cmd.name)}
                        className={`dock-slash-item ${active ? 'dock-slash-item--active' : ''}`}
                      >
                        <span
                          className="truncate font-[family-name:var(--font-mono)] text-[11.5px] font-semibold"
                          style={{ color: active ? 'var(--accent)' : 'var(--text-primary)' }}
                        >
                          /{cmd.name}
                        </span>
                        {cmd.description && (
                          <span
                            className="truncate text-[10.5px]"
                            style={{ color: 'var(--text-secondary)' }}
                            title={cmd.description}
                          >
                            {cmd.description}
                          </span>
                        )}
                      </button>
                    );
                  },
                )}
              </div>
            </div>
          )}

          {/* 存在可用斜杠命令时：380px 单行极简「/ 模式 (N)」入口，绝不撑宽 */}
          {activeSkillCommands.length > 0 && (
            <div className="flex min-w-0 items-center justify-between gap-2">
              <button
                type="button"
                disabled={sendingChat}
                aria-expanded={dockCommandPopoverVisible}
                onClick={() => {
                  if (dockCommandPopoverVisible) {
                    setDockCmdMenuOpen(false);
                    setDockSlashDismissed(true);
                  } else {
                    setDockSlashDismissed(false);
                    setDockCmdMenuOpen(true);
                  }
                }}
                className={`dock-link-btn shrink-0 ${
                  dockCommandPopoverVisible ? 'dock-link-btn--active' : ''
                }`}
              >
                <Terminal className="h-3 w-3 shrink-0" strokeWidth={2} />
                <span>/ 模式 ({activeSkillCommands.length})</span>
                {dockCommandPopoverVisible ? (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronUp className="h-3 w-3 shrink-0" />
                )}
              </button>
              <span
                className="min-w-0 flex-1 truncate text-right text-[10.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                敲 / 快速联想命令
              </span>
            </div>
          )}
          {/* 截图缩略图预览卡 */}
          {(attachedImage || compressingImage) && (
            <div
              className="dock-reveal flex items-center justify-between gap-2 p-1.5"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--accent-border)',
              }}
            >
              {compressingImage ? (
                <div
                  className="flex items-center gap-2 px-1 py-1 text-[11px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
                  <span>正在智能压缩截图（≤1280px）…</span>
                </div>
              ) : (
                attachedImage && (
                  <>
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setLightboxImage({
                            url: attachedImage.dataUrl,
                            caption: `${attachedImage.sourceLabel}（${attachedImage.width}×${attachedImage.height}）`,
                          })
                        }
                        className="relative h-10 w-14 shrink-0 cursor-zoom-in overflow-hidden"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          border: '1px solid var(--border-default)',
                        }}
                        title="点击放大预览截图"
                      >
                        <img
                          src={attachedImage.dataUrl}
                          alt={attachedImage.sourceLabel}
                          className="h-full w-full object-cover"
                        />
                      </button>
                      <div className="flex min-w-0 flex-col">
                        <span
                          className="inline-flex items-center gap-1 truncate text-[11px] font-semibold"
                          style={{ color: 'var(--accent)' }}
                        >
                          <Eye className="h-3 w-3 shrink-0" strokeWidth={2} />
                          <span className="truncate">{attachedImage.sourceLabel}</span>
                        </span>
                        <span
                          className="font-mono text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {attachedImage.width}×{attachedImage.height} · {attachedImage.sizeKb} KB
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setAttachedImage(null)}
                      title="移除截图"
                      aria-label="移除附带截图"
                      className="dock-icon-btn h-6 w-6"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                  </>
                )
              )}
            </div>
          )}

          <div className="flex items-end gap-1.5">
            <input
              ref={fileUploadRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleFileUploadChange}
              className="hidden"
            />
            <button
              type="button"
              disabled={compressingImage || sendingChat}
              onClick={() => fileUploadRef.current?.click()}
              title="选择本地截图上传（也可直接按 Ctrl+V 粘贴剪贴板截图）"
              aria-label="上传截图"
              className="dock-icon-btn h-[38px] w-[34px]"
              style={{
                backgroundColor: 'var(--bg-surface-elevated)',
                borderColor: 'var(--border-default)',
              }}
            >
              <ImagePlus className="h-4 w-4" strokeWidth={1.9} />
            </button>

            {boundWindow && (
              <button
                type="button"
                disabled={capturingExternal || compressingImage || sendingChat}
                onClick={() => void handleCaptureLeftWindow()}
                title={`一键抓取已并排窗口画面（${boundWindow.title}），内置防黑屏检测`}
                aria-label="抓左窗"
                className="dock-capture-btn"
              >
                {capturingExternal ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Camera className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                <span className="whitespace-nowrap text-[9.5px] font-semibold leading-none">抓左窗</span>
              </button>
            )}

            <textarea
              ref={chatInputRef}
              rows={2}
              value={chatInput}
              onChange={(e) => {
                setChatInput(e.target.value);
                setDockSlashDismissed(false);
                if (dockCmdMenuOpen && !e.target.value.startsWith('/')) {
                  setDockCmdMenuOpen(false);
                }
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (dockCommandPopoverVisible) {
                  const activeList = dockSlashAutoOpen
                    ? dockMatchedCommands
                    : activeSkillCommands;
                  if (activeList.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setDockSlashActiveIdx((prev) => (prev + 1) % activeList.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setDockSlashActiveIdx(
                        (prev) => (prev - 1 + activeList.length) % activeList.length,
                      );
                      return;
                    }
                    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                      e.preventDefault();
                      const picked =
                        activeList[Math.min(dockSlashActiveIdx, activeList.length - 1)];
                      if (picked) {
                        handlePickDockSlashCommand(picked.name);
                      }
                      return;
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setDockCmdMenuOpen(false);
                      setDockSlashDismissed(true);
                      return;
                    }
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendChat(chatInput);
                }
              }}
              placeholder={
                attachedImage
                  ? '针对这张截图发问…（Enter 发送）'
                  : activeSkillCommands.length > 0
                    ? '输入 / 呼出模式命令，或 Ctrl+V 贴图直问…'
                    : '输入疑问，或按 Ctrl+V 贴图直问…'
              }
              className="dock-control dock-input-area min-h-[44px] flex-1 resize-none px-2.5 py-1.5 text-[length:var(--font-size-xs)] leading-relaxed"
            />

            <button
              type="button"
              disabled={sendingChat || !chatInput.trim()}
              onClick={() => void handleSendChat(chatInput)}
              title="发送提问（Enter）"
              aria-label="发送提问"
              className="dock-pill-btn dock-pill-btn--primary h-[38px] w-[38px] p-0"
              style={{ borderRadius: 'var(--radius-sm)' }}
            >
              <Send className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>

      {/* 实时听课下课一键复盘弹层（支持引导纯内存演示态无痕呼出） */}
      <LiveSummaryModal
        open={showDemoSummary || liveSummaryOpen}
        demoMode={showDemoSummary}
        liveStatus={showDemoSummary ? DEMO_LIVE_STATUS : liveStatus}
        defaultTitle={
          showDemoSummary
            ? '资料分析直播课 · 增长率速算（演示）'
            : boundWindow
              ? compactWindowLabel(boundWindow.title, boundWindow.processName)
              : '本节实时听课'
        }
        goals={showDemoSummary ? [] : goals}
        defaultGoalId={showDemoSummary ? '' : selectedGoalId}
        defaultEffort={thinkingEffort}
        selectedResource={showDemoSummary ? null : selectedResource}
        capturedGallery={showDemoSummary ? [] : capturedBoardGallery}
        cachedResult={showDemoSummary ? DEMO_LIVE_SUMMARY_RESULT : liveSummaryResult}
        onResultChange={showDemoSummary ? () => undefined : setLiveSummaryResult}
        onRemoveCapturedImage={
          showDemoSummary
            ? () => undefined
            : (imageId) =>
                setCapturedBoardGallery((prev) => prev.filter((item) => item.id !== imageId))
        }
        onSavedToNote={showDemoSummary ? () => undefined : handleLiveSummarySavedToNote}
        onClearTranscript={showDemoSummary ? async () => false : handleClearLiveAsr}
        onDataChanged={showDemoSummary ? undefined : onDataChanged}
        onClose={() => {
          if (showDemoSummary) {
            closeTour(true);
          } else {
            setLiveSummaryOpen(false);
          }
        }}
      />

      {/* 截图放大预览弹窗 */}
      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="放大预览截图"
          className="fixed inset-0 z-50 flex items-center justify-center p-3"
          style={{ backgroundColor: 'var(--bg-overlay)' }}
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="animate-modal-enter flex max-h-[88vh] max-w-full flex-col gap-2 p-2.5"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-default)',
              boxShadow: 'var(--shadow-lg)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[length:var(--font-size-xs)] font-semibold">
                {lightboxImage.caption}
              </span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                aria-label="关闭预览"
                className="dock-icon-btn"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </div>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.caption}
              className="max-h-[75vh] max-w-full object-contain"
              style={{ borderRadius: 'var(--radius-xs)' }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
