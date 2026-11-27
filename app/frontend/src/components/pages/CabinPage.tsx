/**
 * Phase 3 核心入口「学习舱」主工作台（CabinPage）。
 *
 * 三栏沉浸式协同架构：
 * 1. 左侧可折叠资料库轨道：按「全部 / 视频 / PDF」筛选（预留「网页课程（即将上线）」轻标签），
 *    展示进度条、关联目标色点、笔记条数与文件丢失温润提醒（支持一键重新定位路径）；
 * 2. 中央原生学习舞台：零拷贝 HTTP 206 视频舱（含外挂字幕与断点续播）或完全离线 `pdfjs-dist` PDF 舱，
 *    无缝驱动 64×36 帧差去重 9 格编号分镜引擎与鼠标框选原画高清放大；
 * 3. 右侧可折叠「笔记 + 微型视觉助教」双页签栏：离线时间/页码笔记一键回跳与转存认知卡，
 *    视觉助教单图硬控、自动叠加目标 V1.6 专属 Skill、透明展示 Token 与耗时。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Captions,
  FileText,
  Film,
  FolderSearch,
  Globe,
  MonitorPlay,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, ApiError, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import type {
  AiCabinSummarizeFullIn,
  AiStoryboardCellIn,
  GoalOut,
  GoalSkillOut,
  ResourceNoteOut,
  ResourceOut,
  ResourceSummaryCacheOut,
  ResourceType,
} from '@/types/api';
import {
  computeResourcePercent,
  createAttachmentId,
  formatResourceProgress,
  formatSeconds,
  type CabinSeekSignal,
  type CabinVisualAttachment,
  type StoryboardPreset,
} from '@/components/cabin/cabinUtils';
import {
  buildHighResBoardGrid,
  buildSceneAwareStoryboard,
  buildTranscriptCalibrationGrids,
  extractSingleFrameAt,
  planFullVideoWindows,
  STORYBOARD_PRESETS,
  type StoryboardProgressInfo,
} from '@/components/cabin/storyboardEngine';
import { VideoCabinPlayer } from '@/components/cabin/VideoCabinPlayer';
import { PdfCabinViewer } from '@/components/cabin/PdfCabinViewer';
import { WebCabinStage } from '@/components/cabin/WebCabinStage';
import { CabinNotesPanel } from '@/components/cabin/CabinNotesPanel';
import { CabinAiPanel } from '@/components/cabin/CabinAiPanel';
import { CabinHandoutPanel } from '@/components/cabin/CabinHandoutPanel';
import {
  FullSummaryModal,
  type FullSummaryProgressState,
  type FullSummaryRunRequest,
  type FullSummaryStepItem,
} from '@/components/cabin/FullSummaryModal';
import { AddResourceModal } from '@/components/cabin/AddResourceModal';
import '@/components/cabin/cabin.css';

export interface CabinPageProps {
  /** 笔记转存为认知卡等操作后通知 App 同步刷新首页日历时光机 */
  onDataChanged?: () => void;
}

type LibraryFilter = 'all' | 'video' | 'pdf' | 'web';
type RightTabId = 'handout' | 'notes' | 'ai';

/** 从网页资料地址提取干净域名，用于左侧资料卡片与顶栏标识。 */
function extractWebDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '网页课程';
  }
}

const LAST_RESOURCE_KEY = 'study_companion_cabin_last_resource_v1';
const SIDE_WIDTH_KEY = 'study_companion_cabin_side_width_v1';
const MIN_SIDE_WIDTH = 360;
const DEFAULT_SIDE_WIDTH = 392;
const MIN_STAGE_WIDTH = 420;

function loadLastSelectedId(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_RESOURCE_KEY);
    if (!raw) return null;
    const num = Number(raw);
    return Number.isInteger(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

function loadSavedSideWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDE_WIDTH_KEY);
    if (!raw) return DEFAULT_SIDE_WIDTH;
    const num = Number(raw);
    if (Number.isFinite(num) && num >= MIN_SIDE_WIDTH) {
      return Math.round(num);
    }
    return DEFAULT_SIDE_WIDTH;
  } catch {
    return DEFAULT_SIDE_WIDTH;
  }
}

/** 支持 AbortSignal 的轻量轮询等待，取消时立即抛出 AbortError。 */
function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('已取消生成', 'AbortError'));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('已取消生成', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 判断是否为纯文本模型拒收图片的 400 错误（用于精准听课模式自动剥离板书图静默重试）。 */
function isVisionUnsupportedError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 400) return false;
  const detail = error.detail || '';
  return (
    detail.includes('不支持图片') ||
    detail.includes('暂不支持看图') ||
    detail.includes('纯文本') ||
    detail.includes('附带画面')
  );
}

export function CabinPage({ onDataChanged }: CabinPageProps) {
  const { showToast, refreshLlmHealth } = useApp();

  // 资料库与目标
  const [resources, setResources] = useState<ResourceOut[]>([]);
  const [goals, setGoals] = useState<GoalOut[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState<boolean>(true);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('all');
  const [selectedId, setSelectedId] = useState<number | null>(null);

  // 左右栏折叠态与右侧可拖拽宽度（支持记忆到 localStorage）
  const [libraryOpen, setLibraryOpen] = useState<boolean>(true);
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(true);
  const [rightTab, setRightTab] = useState<RightTabId>('notes');
  const [sidePanelWidth, setSidePanelWidth] = useState<number>(loadSavedSideWidth);
  const [isResizingSide, setIsResizingSide] = useState<boolean>(false);
  const workspaceBodyRef = useRef<HTMLDivElement | null>(null);
  const sideWidthRef = useRef<number>(sidePanelWidth);
  sideWidthRef.current = sidePanelWidth;

  // 弹窗与删除确认
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [modalDefaultType, setModalDefaultType] = useState<ResourceType>('video');
  const [editingResource, setEditingResource] = useState<ResourceOut | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  // 当前资料的实时锚点、总时长、跳转指令与笔记列表
  const [liveAnchor, setLiveAnchor] = useState<number>(0);
  const [videoDuration, setVideoDuration] = useState<number>(0);
  const [seekSignal, setSeekSignal] = useState<CabinSeekSignal | null>(null);
  const [notes, setNotes] = useState<ResourceNoteOut[]>([]);
  const [notesLoading, setNotesLoading] = useState<boolean>(false);
  const [noteComposeRequest, setNoteComposeRequest] = useState<{
    anchorValue: number;
    seq: number;
  } | null>(null);

  // 视觉助教附件与智能分镜引擎状态
  const [visualAttachment, setVisualAttachment] = useState<CabinVisualAttachment | null>(null);
  const [attachmentFromHandout, setAttachmentFromHandout] = useState<boolean>(false);
  const [storyboardPreset, setStoryboardPreset] = useState<StoryboardPreset>('economy');
  const [storyboardProgress, setStoryboardProgress] = useState<StoryboardProgressInfo | null>(null);
  const [zoomingCellIndex, setZoomingCellIndex] = useState<number | null>(null);

  // T3.1c 配套 PDF 讲义同屏伴学状态
  const [boundHandout, setBoundHandout] = useState<ResourceOut | null>(null);
  const [handoutLoading, setHandoutLoading] = useState<boolean>(false);
  const [handoutPage, setHandoutPage] = useState<number>(1);
  const [includeHandoutInAsk, setIncludeHandoutInAsk] = useState<boolean>(true);

  // T3.1c/e 全篇课程总结持久化缓存、双模式流水线、目标 Skill 与字幕热重载状态
  const [summaryCache, setSummaryCache] = useState<ResourceSummaryCacheOut | null>(null);
  const [summaryLoading, setSummaryLoading] = useState<boolean>(false);
  const [summaryModalMode, setSummaryModalMode] = useState<'closed' | 'generate' | 'reader'>(
    'closed',
  );
  const [summaryProgress, setSummaryProgress] = useState<FullSummaryProgressState | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [activeGoalSkills, setActiveGoalSkills] = useState<GoalSkillOut[]>([]);
  const [subtitleRefreshSeq, setSubtitleRefreshSeq] = useState<number>(0);

  const storyboardAbortRef = useRef<AbortController | null>(null);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const transcribingResourceIdRef = useRef<number | null>(null);
  const lastStoryboardAnchorRef = useRef<{ time: number; duration: number }>({
    time: 0,
    duration: 0,
  });
  const notesReqSeqRef = useRef<number>(0);
  const handoutReqSeqRef = useRef<number>(0);
  const summaryReqSeqRef = useRef<number>(0);
  const goalSkillsReqSeqRef = useRef<number>(0);

  /** 拉取全部学习资料与活跃学习目标。 */
  const fetchLibraryAndGoals = useCallback(async () => {
    setLoadingLibrary(true);
    setLibraryError(null);
    try {
      const [resList, goalList] = await Promise.all([
        api.getResources(),
        api.getGoals('active').catch(() => [] as GoalOut[]),
      ]);
      setResources(resList);
      setGoals(goalList);

      // 首次进入自动恢复上次学习的资料，若不存在则选中最近打开的第 1 条视频/PDF
      setSelectedId((prev) => {
        if (prev && resList.some((r) => r.id === prev)) {
          return prev;
        }
        const savedId = loadLastSelectedId();
        if (savedId && resList.some((r) => r.id === savedId)) {
          return savedId;
        }
        return resList[0]?.id ?? null;
      });
    } catch (error) {
      setLibraryError(
        getFriendlyErrorMessage(error, '加载学习资料库失败，请确认本地学习服务已启动'),
      );
    } finally {
      setLoadingLibrary(false);
    }
  }, []);

  useEffect(() => {
    void fetchLibraryAndGoals();
  }, [fetchLibraryAndGoals]);

  // 卸载时中止任何未完成的分镜解码、离线转写与全篇总结任务
  useEffect(() => {
    return () => {
      storyboardAbortRef.current?.abort();
      summaryAbortRef.current?.abort();
      if (transcribingResourceIdRef.current !== null) {
        const activeId = transcribingResourceIdRef.current;
        transcribingResourceIdRef.current = null;
        void api.cancelResourceTranscribe(activeId).catch(() => undefined);
      }
      document.body.classList.remove('cabin-resizing');
    };
  }, []);

  /** 计算右侧栏当前允许的最大安全宽度（不超过工作区 50% 且始终为视频主舞台保留 ≥ 420px）。 */
  const computeMaxSideWidth = useCallback((): number => {
    const bodyWidth = workspaceBodyRef.current?.clientWidth ?? 0;
    if (bodyWidth <= 0) {
      return Math.max(MIN_SIDE_WIDTH, Math.floor(window.innerWidth * 0.44));
    }
    const leftReserve = libraryOpen ? 294 : 0;
    const available = bodyWidth - leftReserve - MIN_STAGE_WIDTH - 20;
    const ratioLimit = Math.floor((bodyWidth - leftReserve) * 0.52);
    return Math.max(MIN_SIDE_WIDTH, Math.min(ratioLimit, available));
  }, [libraryOpen]);

  /** 钳位并持久化右侧栏宽度到 localStorage。 */
  const commitSideWidth = useCallback(
    (nextWidth: number, persist = true) => {
      const clamped = Math.max(MIN_SIDE_WIDTH, Math.min(computeMaxSideWidth(), Math.round(nextWidth)));
      setSidePanelWidth(clamped);
      sideWidthRef.current = clamped;
      if (persist) {
        try {
          window.localStorage.setItem(SIDE_WIDTH_KEY, String(clamped));
        } catch {
          // 忽略受限存储环境异常
        }
      }
    },
    [computeMaxSideWidth],
  );

  // 窗口缩放或左栏折叠状态变动时确保右侧栏不越界
  useEffect(() => {
    const syncBounds = () => {
      const maxW = computeMaxSideWidth();
      if (sideWidthRef.current > maxW) {
        setSidePanelWidth(maxW);
        sideWidthRef.current = maxW;
      }
    };
    syncBounds();
    window.addEventListener('resize', syncBounds);
    return () => window.removeEventListener('resize', syncBounds);
  }, [computeMaxSideWidth]);

  /** 拖拽垂直分割手柄实时调整右侧面板宽度（360px ~ 58% 窗口宽）。 */
  const handleStartResize = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sideWidthRef.current;
      setIsResizingSide(true);
      document.body.classList.add('cabin-resizing');

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = startX - moveEvent.clientX;
        const maxW = computeMaxSideWidth();
        const clamped = Math.max(MIN_SIDE_WIDTH, Math.min(maxW, Math.round(startWidth + delta)));
        setSidePanelWidth(clamped);
        sideWidthRef.current = clamped;
      };

      const onMouseUp = () => {
        setIsResizingSide(false);
        document.body.classList.remove('cabin-resizing');
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        commitSideWidth(sideWidthRef.current, true);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [commitSideWidth, computeMaxSideWidth],
  );

  /** 切换右侧页签：严格保持当前右侧栏宽度不变，绝不突然挤占视频区域（需要拉宽时由用户主动拖分割条）。 */
  const handleSelectRightTab = useCallback((tab: RightTabId) => {
    setRightTab(tab);
  }, []);

  const selectedResource = useMemo(
    () => resources.find((item) => item.id === selectedId) ?? null,
    [resources, selectedId],
  );

  const pdfResources = useMemo(
    () => resources.filter((item) => item.resource_type === 'pdf'),
    [resources],
  );

  // 切换选中资料时持久化 ID、拉取笔记/配套讲义/全篇总结缓存、清空旧分镜与图片附件
  useEffect(() => {
    storyboardAbortRef.current?.abort();
    storyboardAbortRef.current = null;
    summaryAbortRef.current?.abort();
    summaryAbortRef.current = null;
    if (transcribingResourceIdRef.current !== null) {
      const prevTransId = transcribingResourceIdRef.current;
      transcribingResourceIdRef.current = null;
      void api.cancelResourceTranscribe(prevTransId).catch(() => undefined);
    }
    setStoryboardProgress(null);
    setSummaryProgress(null);
    setSummaryError(null);
    setSummaryModalMode('closed');
    setVisualAttachment(null);
    setAttachmentFromHandout(false);
    setZoomingCellIndex(null);
    setSeekSignal(null);
    setNoteComposeRequest(null);

    if (!selectedResource) {
      setNotes([]);
      setLiveAnchor(0);
      setVideoDuration(0);
      setBoundHandout(null);
      setSummaryCache(null);
      return;
    }

    // 切到 PDF 主资料时隐藏「配套讲义」页签，避免自己配自己
    if (selectedResource.resource_type !== 'video') {
      setRightTab((prev) => (prev === 'handout' ? 'notes' : prev));
    }

    try {
      window.localStorage.setItem(LAST_RESOURCE_KEY, String(selectedResource.id));
    } catch {
      // 忽略受限环境存储异常
    }

    setLiveAnchor(
      selectedResource.resource_type === 'pdf'
        ? Math.max(1, Math.round(selectedResource.progress_value || 1))
        : selectedResource.progress_value || 0,
    );
    setVideoDuration(selectedResource.resource_type === 'video' ? selectedResource.total_value || 0 : 0);

    // 1. 拉取学习笔记
    const notesSeq = ++notesReqSeqRef.current;
    setNotesLoading(true);
    void api
      .getResourceNotes(selectedResource.id)
      .then((list) => {
        if (notesSeq === notesReqSeqRef.current) {
          setNotes(list);
        }
      })
      .catch((error) => {
        if (notesSeq === notesReqSeqRef.current) {
          showToast(getFriendlyErrorMessage(error, '加载学习笔记失败'), 'error');
          setNotes([]);
        }
      })
      .finally(() => {
        if (notesSeq === notesReqSeqRef.current) {
          setNotesLoading(false);
        }
      });

    // 2. 拉取全篇总结本地持久化缓存（网页课程不提供分镜/全篇总结，跳过请求避免无效 UI）
    const summarySeq = ++summaryReqSeqRef.current;
    if (selectedResource.resource_type === 'web') {
      setSummaryCache(null);
      setSummaryLoading(false);
    } else {
      setSummaryLoading(true);
      setSummaryCache(null);
      void api
        .getResourceSummary(selectedResource.id)
        .then((cached) => {
          if (summarySeq === summaryReqSeqRef.current) {
            setSummaryCache(cached);
          }
        })
        .catch(() => {
          if (summarySeq === summaryReqSeqRef.current) {
            setSummaryCache(null);
          }
        })
        .finally(() => {
          if (summarySeq === summaryReqSeqRef.current) {
            setSummaryLoading(false);
          }
        });
    }

    // 3. 若当前为视频资料，拉取绑定的配套 PDF 讲义
    const handoutSeq = ++handoutReqSeqRef.current;
    if (selectedResource.resource_type === 'video') {
      setHandoutLoading(true);
      setBoundHandout(null);
      void api
        .getResourceHandout(selectedResource.id)
        .then((res) => {
          if (handoutSeq === handoutReqSeqRef.current) {
            setBoundHandout(res.handout);
            setHandoutPage(Math.max(1, Math.round(res.handout?.progress_value || 1)));
            setIncludeHandoutInAsk(true);
          }
        })
        .catch(() => {
          if (handoutSeq === handoutReqSeqRef.current) {
            setBoundHandout(null);
          }
        })
        .finally(() => {
          if (handoutSeq === handoutReqSeqRef.current) {
            setHandoutLoading(false);
          }
        });
    } else {
      setBoundHandout(null);
      setHandoutLoading(false);
    }
  }, [selectedResource?.id, showToast]);

  // 感知当前课程关联目标下已激活的 V1.6 专属 Skill（供全篇总结思考强度智能升档提示使用）
  useEffect(() => {
    const seq = ++goalSkillsReqSeqRef.current;
    const goalId = selectedResource?.goal_id;
    if (!goalId) {
      setActiveGoalSkills([]);
      return;
    }
    void api
      .getGoalSkills(goalId)
      .then((list) => {
        if (seq === goalSkillsReqSeqRef.current) {
          setActiveGoalSkills(list.filter((item) => item.enabled));
        }
      })
      .catch(() => {
        if (seq === goalSkillsReqSeqRef.current) {
          setActiveGoalSkills([]);
        }
      });
  }, [selectedResource?.goal_id]);

  const filteredResources = useMemo(() => {
    return resources.filter((item) => {
      if (libraryFilter === 'video') return item.resource_type === 'video';
      if (libraryFilter === 'pdf') return item.resource_type === 'pdf';
      if (libraryFilter === 'web') return item.resource_type === 'web';
      return true;
    });
  }, [resources, libraryFilter]);

  /** 进度保存成功后同步更新本地资料列表中的进度条与总时长/总页数。 */
  const handleProgressSynced = useCallback((updated: ResourceOut) => {
    setResources((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  /** 同步更新资料列表中的笔记计数。 */
  const handleNotesChanged = useCallback(
    (nextNotes: ResourceNoteOut[]) => {
      setNotes(nextNotes);
      if (selectedId != null) {
        setResources((prev) =>
          prev.map((item) =>
            item.id === selectedId ? { ...item, note_count: nextNotes.length } : item,
          ),
        );
      }
    },
    [selectedId],
  );

  /** AI 助教一键存入笔记后，立即把新笔记合入当前笔记时间轴。 */
  const handleNoteAppendedFromAi = useCallback(
    (created: ResourceNoteOut) => {
      setNotes((prev) => {
        const next = [...prev, created].sort(
          (a, b) => a.anchor_value - b.anchor_value || a.id - b.id,
        );
        if (selectedId != null) {
          setResources((list) =>
            list.map((item) =>
              item.id === selectedId ? { ...item, note_count: next.length } : item,
            ),
          );
        }
        return next;
      });
    },
    [selectedId],
  );

  /** 统一驱动左侧视频或 PDF 跳转至指定锚点。 */
  const handleJumpTo = useCallback((anchorValue: number) => {
    setSeekSignal((prev) => ({
      value: anchorValue,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, []);

  /** 点击「记此刻笔记 / 记本页笔记」：自动展开右侧栏切至笔记页签并聚焦输入框。 */
  const handleTakeNoteAt = useCallback((anchorValue: number) => {
    setRightPanelOpen(true);
    setRightTab('notes');
    setNoteComposeRequest((prev) => ({
      anchorValue,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, []);

  /** 收到主舞台拍帧、框选裁切或分镜图时：自动展开右侧栏切至视觉助教并展示预览卡。 */
  const handleAttachVisual = useCallback((attachment: CabinVisualAttachment) => {
    setVisualAttachment(attachment);
    setAttachmentFromHandout(false);
    setRightPanelOpen(true);
    setRightTab('ai');
  }, []);

  /** 收到右侧「配套 PDF 讲义」拍页或框选公式图时：标记来源并切至视觉助教带图提问。 */
  const handleAttachVisualFromHandout = useCallback((attachment: CabinVisualAttachment) => {
    setVisualAttachment(attachment);
    setAttachmentFromHandout(true);
    setRightPanelOpen(true);
    setRightTab('ai');
  }, []);

  /** 为当前视频绑定或解绑已有 PDF 讲义。 */
  const handleBindHandout = useCallback(
    async (handoutId: number | null) => {
      if (!selectedResource || selectedResource.resource_type !== 'video') return;
      try {
        const res = await api.bindResourceHandout(selectedResource.id, { handout_id: handoutId });
        setBoundHandout(res.handout);
        if (res.handout) {
          setHandoutPage(Math.max(1, Math.round(res.handout.progress_value || 1)));
          setIncludeHandoutInAsk(true);
          showToast(`已绑定配套讲义「${res.handout.title}」`, 'success');
        } else {
          showToast('已解绑配套讲义（PDF 资料与原文件保留完好）', 'info');
        }
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '更新配套讲义绑定失败'), 'error');
      }
    },
    [selectedResource, showToast],
  );

  /** 零拷贝登记本地 PDF 讲义并一步绑定到当前视频。 */
  const handleImportAndBindPdf = useCallback(
    async (sourcePath: string) => {
      if (!selectedResource || selectedResource.resource_type !== 'video') return;
      try {
        const created = await api.createResource({
          resource_type: 'pdf',
          source_path: sourcePath,
          goal_id: selectedResource.goal_id,
        });
        setResources((prev) =>
          prev.some((item) => item.id === created.id)
            ? prev.map((item) => (item.id === created.id ? created : item))
            : [created, ...prev],
        );
        const bound = await api.bindResourceHandout(selectedResource.id, {
          handout_id: created.id,
        });
        setBoundHandout(bound.handout);
        setHandoutPage(Math.max(1, Math.round(bound.handout?.progress_value || 1)));
        setIncludeHandoutInAsk(true);
        showToast(`已零拷贝导入并绑定配套讲义「${created.title}」`, 'success');
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '导入并绑定 PDF 讲义失败'), 'error');
      }
    },
    [selectedResource, showToast],
  );

  /** 配套讲义翻页/总页数断点保存成功后同步更新绑定讲义与左侧资料库状态。 */
  const handleHandoutProgressSynced = useCallback((updated: ResourceOut) => {
    setBoundHandout((prev) => (prev && prev.id === updated.id ? updated : prev));
    setResources((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  /** 网页舞台抓取当前集网址一键记入笔记后，合入右侧笔记列表并切至笔记页签。 */
  const handleWebNoteCreated = useCallback(
    (created: ResourceNoteOut) => {
      handleNoteAppendedFromAi(created);
      setRightPanelOpen(true);
      setRightTab('notes');
    },
    [handleNoteAppendedFromAi],
  );

  /** 打开全篇课程总结预算确认弹窗（仅本地视频与 PDF 开放）。 */
  const handleOpenFullSummary = useCallback(() => {
    if (!selectedResource || selectedResource.resource_type === 'web') return;
    setSummaryError(null);
    setSummaryModalMode('generate');
  }, [selectedResource]);

  /** 中止正在进行的全篇课程总结任务（精准模式转写中同步通知后端取消）。 */
  const handleCancelFullSummary = useCallback(() => {
    summaryAbortRef.current?.abort();
    if (transcribingResourceIdRef.current !== null) {
      const activeId = transcribingResourceIdRef.current;
      transcribingResourceIdRef.current = null;
      void api.cancelResourceTranscribe(activeId).catch(() => undefined);
    }
  }, []);

  /**
   * 执行全篇课程总结流水线：
   * - PDF：0 视觉 Token 本地正文区间总结；
   * - 视频「精准听课总结」：3 阶段（① 本机离线转写/秒复用字幕 → ② 刷新播放器字幕 + 抽取 1~2 张 2×2 高清板书校准图 → ③ `video_transcript` 学霸复盘讲义，纯文本模型自动剥离图片静默重试）；
   * - 视频「轻量快速总结」：每 10 分钟 1 段 `1050×588` 2×2 高清板书终态拼图（单格 525×294，自动跳过空白白板）。
   */
  const handleStartFullSummary = useCallback(
    async (req: FullSummaryRunRequest) => {
      if (!selectedResource) return;

      summaryAbortRef.current?.abort();
      const controller = new AbortController();
      summaryAbortRef.current = controller;
      setSummaryError(null);
      const thinkingEffort = req.thinkingEffort ?? 'auto';

      try {
        if (req.kind === 'pdf') {
          const startPage = Math.max(1, req.startPage ?? 1);
          const endPage = Math.max(startPage, req.endPage ?? 30);
          const spanLabel = `第 ${startPage}~${endPage} 页`;
          setSummaryProgress({
            currentStep: 1,
            totalSteps: 1,
            percent: 30,
            stageText: `步骤 1/1 · 正在本地抽取 ${spanLabel} 正文并生成结构化总结（0 视觉 Token）…`,
            steps: [{ label: 'PDF 区间纯文本抽取与全篇汇总', spanLabel, status: 'running' }],
          });

          const saved = await api.aiCabinSummarizeFull(
            {
              resource_id: selectedResource.id,
              mode: 'pdf_range',
              start_page: startPage,
              end_page: endPage,
              span_label: spanLabel,
              thinking_effort: thinkingEffort,
            },
            controller.signal,
          );

          setSummaryCache(saved);
          setSummaryProgress(null);
          setSummaryModalMode('closed');
          setRightPanelOpen(true);
          setRightTab('ai');
          showToast(`PDF 章节总结已生成并保存（共 ${saved.total_tokens} Token）`, 'success');
          return;
        }

        const effectiveDuration =
          videoDuration > 0 ? videoDuration : selectedResource.total_value || 600;
        const useHandout = Boolean(req.includeHandout && boundHandout);
        const videoSrc = api.getResourceStreamUrl(selectedResource.id);

        // ==================== 分支 A：精准听课总结（3 阶段流水线） ====================
        if (req.videoMode === 'transcript') {
          const startSec = Math.max(0, req.startSec ?? 0);
          const endSec = Math.max(startSec + 1, req.endSec ?? effectiveDuration);
          const spanLabel = `${formatSeconds(startSec)} ~ ${formatSeconds(endSec)}`;
          const language = req.language ?? 'auto';
          const forceRetranscribe = Boolean(req.forceRetranscribe);

          const steps: FullSummaryStepItem[] = [
            { label: '本机离线转写字幕', status: 'pending' },
            { label: '挂载字幕并抽取 2×2 高清板书终态校准图', status: 'pending' },
            { label: '视觉校准语音 · 生成学霸复盘讲义', spanLabel, status: 'pending' },
          ];

          let transcribedFresh = false;

          // 阶段 ①：本机离线转写字幕（已有字幕且未勾选覆盖则 0 秒跳过）
          if (selectedResource.has_subtitle && !forceRetranscribe) {
            steps[0] = {
              ...steps[0],
              status: 'done',
              spanLabel: '复用已有字幕 · 0 秒跳过',
            };
            setSummaryProgress({
              currentStep: 1,
              totalSteps: 3,
              percent: 34,
              stageText: '步骤 1/3 · 已检测到本课字幕，直接 0 秒复用…',
              steps: [...steps],
            });
          } else {
            transcribingResourceIdRef.current = selectedResource.id;
            steps[0] = { ...steps[0], status: 'running', spanLabel: '正在启动离线听课引擎…' };
            setSummaryProgress({
              currentStep: 1,
              totalSteps: 3,
              percent: 6,
              stageText: '步骤 1/3 · 正在启动本机离线语音转写（SenseVoice-Small int8）…',
              steps: [...steps],
            });

            let job = await api.startResourceTranscribe(selectedResource.id, {
              language,
              force: forceRetranscribe,
            });

            while (job.status === 'running' || job.status === 'idle') {
              if (controller.signal.aborted) {
                throw new DOMException('已取消生成', 'AbortError');
              }
              const totalSecDisp = job.total_sec > 0 ? job.total_sec : effectiveDuration;
              const detailText = `已转写 ${formatSeconds(job.current_sec)} / ${formatSeconds(totalSecDisp)} · 已识别 ${job.segment_count} 句 · ${job.progress_pct}%`;
              const mappedPct = Math.max(8, Math.min(54, 8 + Math.round((job.progress_pct / 100) * 46)));
              steps[0] = { ...steps[0], status: 'running', spanLabel: detailText };
              setSummaryProgress({
                currentStep: 1,
                totalSteps: 3,
                percent: mappedPct,
                stageText: `步骤 1/3 · 本机离线转写字幕：${detailText}`,
                steps: [...steps],
              });

              await sleepWithSignal(900, controller.signal);
              job = await api.getResourceTranscribeStatus(selectedResource.id);
            }

            transcribingResourceIdRef.current = null;

            if (job.status === 'cancelled') {
              throw new DOMException('已取消生成', 'AbortError');
            }
            if (job.status === 'failed') {
              throw new Error(job.error || '本机离线语音转写未能完成，请检查视频音轨后重试');
            }

            transcribedFresh = !job.reused_existing;
            steps[0] = {
              ...steps[0],
              status: 'done',
              spanLabel: job.reused_existing
                ? '复用已有字幕'
                : `已识别 ${job.segment_count} 句字幕`,
            };
          }

          if (controller.signal.aborted) {
            throw new DOMException('已取消生成', 'AbortError');
          }

          // 阶段 ②：刷新资料立即挂载 .srt 字幕 + 抽取 1~2 张 2×2 高清板书终态校准图
          steps[1] = { ...steps[1], status: 'running', spanLabel: '刷新字幕并扫描板书终态…' };
          setSummaryProgress({
            currentStep: 2,
            totalSteps: 3,
            percent: 56,
            stageText: '步骤 2/3 · 正在挂载新字幕并抽取 2×2 高清板书终态校准图…',
            steps: [...steps],
          });

          try {
            const refreshed = await api.getResource(selectedResource.id);
            const mergedRefreshed: ResourceOut = {
              ...refreshed,
              progress_value: liveAnchor > 0 ? liveAnchor : refreshed.progress_value,
            };
            setResources((prev) =>
              prev.map((item) => (item.id === mergedRefreshed.id ? mergedRefreshed : item)),
            );
            if (transcribedFresh) {
              setSubtitleRefreshSeq((seq) => seq + 1);
            }
          } catch {
            // 资料刷新偶发异常不阻断后续总结
          }

          let calibrationImages: string[] = [];
          try {
            const calResult = await buildTranscriptCalibrationGrids({
              videoSrc,
              startSec,
              endSec,
              durationHint: effectiveDuration,
              signal: controller.signal,
              onProgress: (info) => {
                const mappedPct = Math.min(78, 58 + Math.round((info.percent / 100) * 20));
                setSummaryProgress((prev) =>
                  prev
                    ? {
                        ...prev,
                        currentStep: 2,
                        percent: mappedPct,
                        stageText: `步骤 2/3 · ${info.stage}`,
                      }
                    : prev,
                );
              },
            });
            calibrationImages = calResult.images;
          } catch (calErr) {
            if (calErr instanceof DOMException && calErr.name === 'AbortError') {
              throw calErr;
            }
            // 若离屏画布解码遇冷门编码异常，降级为纯逐字稿继续生成复盘讲义
            calibrationImages = [];
          }

          steps[1] = {
            ...steps[1],
            status: 'done',
            spanLabel:
              calibrationImages.length > 0
                ? `${calibrationImages.length} 张 2×2 板书校准图（${calibrationImages.length * 4} 帧）`
                : '纯逐字稿模式',
          };

          // 阶段 ③：调用 video_transcript 生成学霸复盘讲义（纯文本模型自动剥离图片静默重试 1 次）
          steps[2] = { ...steps[2], status: 'running' };
          setSummaryProgress({
            currentStep: 3,
            totalSteps: 3,
            percent: 82,
            stageText: '步骤 3/3 · 正在以高清板书校准口播逐字稿，生成学霸复盘讲义…',
            steps: [...steps],
          });

          const fullPayload: AiCabinSummarizeFullIn = {
            resource_id: selectedResource.id,
            span_label: spanLabel,
            mode: 'video_transcript',
            start_sec: startSec,
            end_sec: endSec,
            extra_images: calibrationImages,
            handout_resource_id: useHandout && boundHandout ? boundHandout.id : null,
            handout_page: useHandout ? handoutPage : null,
            include_handout: useHandout,
            thinking_effort: thinkingEffort,
          };

          let saved: ResourceSummaryCacheOut;
          let fellBackToTextOnly = false;
          try {
            saved = await api.aiCabinSummarizeFull(fullPayload, controller.signal);
          } catch (askErr) {
            if (calibrationImages.length > 0 && isVisionUnsupportedError(askErr)) {
              fellBackToTextOnly = true;
              setSummaryProgress({
                currentStep: 3,
                totalSteps: 3,
                percent: 88,
                stageText: '步骤 3/3 · 当前模型为纯文本模式，正在自动剥离板书图以完整逐字稿重试…',
                steps: [...steps],
              });
              saved = await api.aiCabinSummarizeFull(
                { ...fullPayload, extra_images: [] },
                controller.signal,
              );
            } else {
              throw askErr;
            }
          }

          setSummaryCache(saved);
          setSummaryProgress(null);
          setSummaryModalMode('closed');
          setRightPanelOpen(true);
          setRightTab('ai');
          if (fellBackToTextOnly) {
            showToast(
              `当前模型不支持图片，已自动改用完整逐字稿生成精准复盘讲义（共 ${saved.total_tokens} Token）`,
              'info',
            );
          } else {
            showToast(`精准听课复盘讲义已生成并保存（共 ${saved.total_tokens} Token）`, 'success');
          }
          return;
        }

        // ==================== 分支 B：轻量快速总结（2×2 高清板书终态拼图） ====================
        const plan = planFullVideoWindows(effectiveDuration, {
          startSec: req.startSec,
          endSec: req.endSec,
        });

        if (plan.mode === 'video_single') {
          const win = plan.windows[0];
          const steps: FullSummaryStepItem[] = [
            {
              label: '提取 2×2 高清板书终态拼图并直出总结',
              spanLabel: plan.spanLabel,
              status: 'running',
            },
          ];
          setSummaryProgress({
            currentStep: 1,
            totalSteps: 1,
            percent: 12,
            stageText: `步骤 1/1 · 正在扫描 ${plan.spanLabel} 笔迹密度并构建 2×2 高清板书终态图…`,
            steps,
          });

          const grid = await buildHighResBoardGrid({
            videoSrc,
            startSec: win.startSec,
            endSec: win.endSec,
            durationHint: effectiveDuration,
            signal: controller.signal,
            onProgress: (info) => {
              setSummaryProgress((prev) =>
                prev
                  ? {
                      ...prev,
                      percent: Math.max(10, Math.round(info.percent * 0.55)),
                      stageText: `步骤 1/1 · ${info.stage}`,
                    }
                  : prev,
              );
            },
          });

          setSummaryProgress({
            currentStep: 1,
            totalSteps: 1,
            percent: 68,
            stageText: '步骤 1/1 · 正在融合 2×2 高清板书终态与字幕生成全篇总结…',
            steps,
          });

          const saved = await api.aiCabinSummarizeFull(
            {
              resource_id: selectedResource.id,
              span_label: plan.spanLabel,
              mode: 'video_single',
              image_data_url: grid.dataUrl,
              cell_manifest: grid.cells,
              start_sec: win.startSec,
              end_sec: win.endSec,
              handout_resource_id: useHandout && boundHandout ? boundHandout.id : null,
              handout_page: useHandout ? handoutPage : null,
              include_handout: useHandout,
              thinking_effort: thinkingEffort,
            },
            controller.signal,
          );

          setSummaryCache(saved);
          setSummaryProgress(null);
          setSummaryModalMode('closed');
          setRightPanelOpen(true);
          setRightTab('ai');
          showToast(`全篇课程总结已生成并保存（共 ${saved.total_tokens} Token）`, 'success');
          return;
        }

        // 长视频轻量多窗流水线：每 10 分钟 1 张 2×2 高清板书终态图提炼 + 1 次纯文本汇总
        const totalSteps = plan.estimatedSteps;
        const steps: FullSummaryStepItem[] = [
          ...plan.windows.map((w) => ({
            label: `第 ${w.windowIndex}/${plan.windows.length} 段 2×2 板书提炼`,
            spanLabel: w.spanLabel,
            status: 'pending' as const,
          })),
          {
            label: '融合去重生成全篇课程总结',
            spanLabel: plan.spanLabel,
            status: 'pending' as const,
          },
        ];

        const chunkSummaries: string[] = [];
        let priorTokens = 0;
        let priorLatencyMs = 0;

        for (let i = 0; i < plan.windows.length; i++) {
          const w = plan.windows[i];
          const stepNum = i + 1;
          steps[i] = { ...steps[i], status: 'running' };
          const basePct = Math.round((i / totalSteps) * 100);
          const stepSpanPct = 100 / totalSteps;

          setSummaryProgress({
            currentStep: stepNum,
            totalSteps,
            percent: Math.max(4, basePct + 2),
            stageText: `步骤 ${stepNum}/${totalSteps} · 正在扫描第 ${w.windowIndex}/${plan.windows.length} 段（${w.spanLabel}）2×2 高清板书终态…`,
            steps: [...steps],
          });

          const grid = await buildHighResBoardGrid({
            videoSrc,
            startSec: w.startSec,
            endSec: w.endSec,
            durationHint: effectiveDuration,
            signal: controller.signal,
            onProgress: (info) => {
              const subPct = Math.round(basePct + (info.percent / 100) * stepSpanPct * 0.55);
              setSummaryProgress((prev) =>
                prev
                  ? {
                      ...prev,
                      percent: Math.min(96, Math.max(4, subPct)),
                      stageText: `步骤 ${stepNum}/${totalSteps} · 第 ${w.windowIndex}/${plan.windows.length} 段（${w.spanLabel}）${info.stage}`,
                    }
                  : prev,
              );
            },
          });

          setSummaryProgress({
            currentStep: stepNum,
            totalSteps,
            percent: Math.min(96, Math.round(basePct + stepSpanPct * 0.65)),
            stageText: `步骤 ${stepNum}/${totalSteps} · 正在提炼第 ${w.windowIndex}/${plan.windows.length} 段（${w.spanLabel}）核心要点…`,
            steps: [...steps],
          });

          const chunkRes = await api.aiCabinSummarizeChunk(
            {
              resource_id: selectedResource.id,
              window_index: w.windowIndex,
              total_windows: plan.windows.length,
              start_sec: w.startSec,
              end_sec: w.endSec,
              image_data_url: grid.dataUrl,
              cell_manifest: grid.cells,
              handout_resource_id: useHandout && boundHandout ? boundHandout.id : null,
              handout_page: useHandout ? handoutPage : null,
              include_handout: useHandout,
              thinking_effort: thinkingEffort,
            },
            controller.signal,
          );

          chunkSummaries.push(chunkRes.chunk_summary);
          priorTokens += chunkRes.total_tokens;
          priorLatencyMs += chunkRes.latency_ms;
          steps[i] = { ...steps[i], status: 'done', tokens: chunkRes.total_tokens };
        }

        // 最后一步：纯文本全篇融合汇总与自动持久化缓存
        const lastIdx = steps.length - 1;
        steps[lastIdx] = { ...steps[lastIdx], status: 'running' };
        setSummaryProgress({
          currentStep: totalSteps,
          totalSteps,
          percent: 92,
          stageText: `步骤 ${totalSteps}/${totalSteps} · 正在融合 ${plan.windows.length} 段要点并生成全篇课程总结…`,
          steps: [...steps],
        });

        const saved = await api.aiCabinSummarizeFull(
          {
            resource_id: selectedResource.id,
            span_label: plan.spanLabel,
            mode: 'video_chunks',
            chunk_summaries: chunkSummaries,
            handout_resource_id: useHandout && boundHandout ? boundHandout.id : null,
            handout_page: useHandout ? handoutPage : null,
            include_handout: useHandout,
            prior_tokens: priorTokens,
            prior_latency_ms: priorLatencyMs,
            thinking_effort: thinkingEffort,
          },
          controller.signal,
        );

        setSummaryCache(saved);
        setSummaryProgress(null);
        setSummaryModalMode('closed');
        setRightPanelOpen(true);
        setRightTab('ai');
        showToast(`全篇课程总结已生成并保存到本地（总计 ${saved.total_tokens} Token）`, 'success');
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          showToast('已取消全篇课程总结生成', 'info');
        } else {
          setSummaryError(
            getFriendlyErrorMessage(err, '生成全篇课程总结失败，请检查模型连接后重试'),
          );
        }
      } finally {
        transcribingResourceIdRef.current = null;
        if (summaryAbortRef.current === controller) {
          summaryAbortRef.current = null;
          setSummaryProgress(null);
        }
        void refreshLlmHealth();
      }
    },
    [boundHandout, handoutPage, liveAnchor, refreshLlmHealth, selectedResource, showToast, videoDuration],
  );

  /** 将全篇总结一键存入本课时间戳/页码笔记。 */
  const handleSaveSummaryToNote = useCallback(async () => {
    if (!selectedResource || !summaryCache) return;
    try {
      const isPdf = selectedResource.resource_type === 'pdf';
      const created = await api.createResourceNote(selectedResource.id, {
        content: summaryCache.summary_markdown.slice(0, 2900),
        anchor_type: isPdf ? 'page' : 'time',
        anchor_value: isPdf ? 1 : 0,
        anchor_label: '全篇总结',
        quote_text: `${summaryCache.mode_label} · ${summaryCache.span_label}（${summaryCache.total_tokens} Token）`.slice(
          0,
          950,
        ),
      });
      handleNoteAppendedFromAi(created);
      showToast('已将全篇课程总结存入本课笔记', 'success');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '存入本课笔记失败'), 'error');
      throw error;
    }
  }, [handleNoteAppendedFromAi, selectedResource, showToast, summaryCache]);

  /** 将全篇总结一键转存为今日学习认知卡（联动日历时光机与 AI 伴学记忆）。 */
  const handlePromoteSummaryToCard = useCallback(async () => {
    if (!selectedResource || !summaryCache) return;
    try {
      const header = `【全篇总结 · ${selectedResource.title}（${summaryCache.span_label}）】`;
      const body = `${header}\n${summaryCache.summary_markdown}`.slice(0, 1950);
      await api.createReflection({
        goal_id: selectedResource.goal_id,
        user_note: `${header} 已完成全篇课程总结梳理。`.slice(0, 1950),
        knowledge_card: body,
        mastery_level: 2,
      });
      onDataChanged?.();
      showToast('已转存为今日学习认知卡，可在首页日历时光机随时回看', 'success');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '转存学习认知卡失败'), 'error');
      throw error;
    }
  }, [onDataChanged, selectedResource, showToast, summaryCache]);

  /** 清空当前资料的全篇总结本地缓存。 */
  const handleClearSummaryCache = useCallback(async () => {
    if (!selectedResource) return;
    try {
      await api.deleteResourceSummary(selectedResource.id);
      setSummaryCache(null);
      showToast('已清空本课全篇总结本地缓存', 'info');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '清空缓存失败'), 'error');
    }
  }, [selectedResource, showToast]);

  /** 运行离屏 64×36 帧差去重 + 42px 对齐 9 格编号分镜引擎。 */
  const runStoryboardBuild = useCallback(
    async (anchorTime: number, durationHint: number, preset: StoryboardPreset) => {
      if (!selectedResource || selectedResource.resource_type !== 'video') return;
      if (!selectedResource.file_exists) {
        showToast('原视频文件未找到，请先重新定位本地路径', 'warning');
        return;
      }

      storyboardAbortRef.current?.abort();
      const controller = new AbortController();
      storyboardAbortRef.current = controller;
      lastStoryboardAnchorRef.current = { time: anchorTime, duration: durationHint };
      setStoryboardPreset(preset);
      setStoryboardProgress({ percent: 2, stage: '正在初始化智能分镜引擎…' });

      try {
        const result = await buildSceneAwareStoryboard({
          videoSrc: api.getResourceStreamUrl(selectedResource.id),
          currentTime: anchorTime,
          durationHint: durationHint || selectedResource.total_value,
          preset,
          onProgress: (info) => setStoryboardProgress(info),
          signal: controller.signal,
        });

        const spec = STORYBOARD_PRESETS[preset];
        handleAttachVisual({
          id: createAttachmentId('storyboard'),
          mode: 'storyboard',
          dataUrl: result.dataUrl,
          width: result.width,
          height: result.height,
          anchorValue: anchorTime,
          anchorLabel: `${formatSeconds(result.windowStart)} ~ ${formatSeconds(result.windowEnd)}`,
          preset,
          estimatedTokens: spec.estimatedTokens,
          cells: result.cells,
          caption: `9 格编号分镜 · ${formatSeconds(result.windowStart)} ~ ${formatSeconds(result.windowEnd)}（去重筛选 ${result.uniqueSceneCount}/${result.scannedCount} 场景）`,
        });
        showToast(
          `智能分镜已就绪（${result.width}×${result.height} · ≈${spec.estimatedTokens} Token）`,
          'success',
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          showToast('已取消智能分镜生成', 'info');
        } else {
          showToast(
            err instanceof Error ? err.message : '生成智能分镜失败，可改用「拍当前帧」提问',
            'error',
          );
        }
      } finally {
        if (storyboardAbortRef.current === controller) {
          storyboardAbortRef.current = null;
          setStoryboardProgress(null);
        }
      }
    },
    [handleAttachVisual, selectedResource, showToast],
  );

  const handleCancelStoryboard = useCallback(() => {
    storyboardAbortRef.current?.abort();
  }, []);

  /** 在右侧视觉助教内切换分镜省流/清晰档时，用同一锚点瞬时重绘拼图。 */
  const handleSwitchStoryboardPreset = useCallback(
    (nextPreset: StoryboardPreset) => {
      if (nextPreset === storyboardPreset && visualAttachment?.preset === nextPreset) return;
      const { time, duration } = lastStoryboardAnchorRef.current;
      void runStoryboardBuild(time || liveAnchor, duration, nextPreset);
    },
    [liveAnchor, runStoryboardBuild, storyboardPreset, visualAttachment?.preset],
  );

  /** 点击分镜单格「仅放大此格」：离屏抽取该时刻单帧原画，替换当前附件进入高清晰读公式模式。 */
  const handleZoomStoryboardCell = useCallback(
    async (cell: AiStoryboardCellIn) => {
      if (!selectedResource || selectedResource.resource_type !== 'video') return;
      setZoomingCellIndex(cell.index);
      try {
        const frame = await extractSingleFrameAt(
          api.getResourceStreamUrl(selectedResource.id),
          cell.timestamp,
          1050,
        );
        handleJumpTo(cell.timestamp);
        handleAttachVisual({
          id: createAttachmentId(`cell-${cell.index}`),
          mode: 'frame',
          dataUrl: frame.dataUrl,
          width: frame.width,
          height: frame.height,
          anchorValue: cell.timestamp,
          anchorLabel: cell.label,
          caption: `单格原画放大 · 第${cell.index}格 ${cell.label}`,
        });
        showToast(`已将第 ${cell.index} 格（${cell.label}）放大为单帧原画`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '单格放大失败，请重试', 'error');
      } finally {
        setZoomingCellIndex(null);
      }
    },
    [handleAttachVisual, handleJumpTo, selectedResource, showToast],
  );

  /** 新增或编辑资料成功后的状态合并。 */
  const handleResourceSaved = useCallback(
    (saved: ResourceOut, isNew: boolean) => {
      setResources((prev) => {
        const exists = prev.some((item) => item.id === saved.id);
        if (exists) {
          return prev.map((item) => (item.id === saved.id ? saved : item));
        }
        return [saved, ...prev];
      });
      setBoundHandout((prev) => (prev && prev.id === saved.id ? saved : prev));
      // 若正在重新定位配套讲义 PDF，保持主舞台停留在当前视频不跳走
      const updatingBoundHandoutOnly =
        !isNew && boundHandout && saved.id === boundHandout.id && selectedId !== saved.id;
      if (!updatingBoundHandoutOnly) {
        setSelectedId(saved.id);
      }
      showToast(
        isNew ? `已登记「${saved.title}」，开始沉浸学习吧` : `已更新「${saved.title}」`,
        'success',
      );
    },
    [boundHandout, selectedId, showToast],
  );

  /** 删除资料书签及笔记（后端严格保证绝不触碰硬盘原始文件）。 */
  const handleDeleteResource = useCallback(
    async (resource: ResourceOut) => {
      try {
        await api.deleteResource(resource.id);
        setConfirmDeleteId(null);
        setBoundHandout((prev) => (prev && prev.id === resource.id ? null : prev));
        setResources((prev) => {
          const remaining = prev.filter((item) => item.id !== resource.id);
          if (selectedId === resource.id) {
            setSelectedId(remaining[0]?.id ?? null);
          }
          return remaining;
        });
        showToast(
          resource.resource_type === 'web'
            ? '已从学习舱移除该网页课程书签与笔记'
            : '已从学习舱移除书签与笔记（硬盘上的原文件完好保留）',
          'info',
        );
      } catch (error) {
        showToast(getFriendlyErrorMessage(error, '移除资料失败'), 'error');
      }
    },
    [selectedId, showToast],
  );

  const openAddModal = useCallback((type: ResourceType = 'video') => {
    setEditingResource(null);
    setModalDefaultType(type);
    setModalOpen(true);
  }, []);

  const openEditModal = useCallback((res: ResourceOut) => {
    setEditingResource(res);
    setModalOpen(true);
  }, []);

  return (
    <div className="cabin-shell">
      {/* ==================== 顶部精炼工作台操作条 ==================== */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setLibraryOpen((prev) => !prev)}
            title={libraryOpen ? '收起左侧资料库，获得更大观影与阅读视野' : '展开左侧资料库'}
            className="cabin-tool-btn"
          >
            {libraryOpen ? (
              <PanelLeftClose className="h-4 w-4" strokeWidth={2} />
            ) : (
              <PanelLeftOpen className="h-4 w-4" strokeWidth={2} />
            )}
            <span>{libraryOpen ? '收起资料库' : `资料库（${resources.length}）`}</span>
          </button>

          {selectedResource && (
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="truncate text-[length:var(--font-size-base)] font-semibold"
                title={selectedResource.title}
              >
                {selectedResource.title}
              </span>

              {selectedResource.goal_title && (
                <span
                  className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium sm:inline-flex"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: selectedResource.goal_color || 'var(--accent)' }}
                  />
                  <span className="max-w-[140px] truncate">{selectedResource.goal_title}</span>
                </span>
              )}

              {selectedResource.resource_type === 'web' && (
                <span
                  className="hidden shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 font-mono text-[11px] font-medium md:inline-flex"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <Globe className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>{extractWebDomain(selectedResource.source_path)}</span>
                </span>
              )}

              {selectedResource.has_subtitle && (
                <span
                  className="hidden shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium md:inline-flex"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--status-on-soft)',
                    border: '1px solid var(--status-on-border)',
                    color: 'var(--status-on)',
                  }}
                >
                  <Captions className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>已挂载字幕</span>
                </span>
              )}

              {selectedResource.resource_type === 'video' && boundHandout && (
                <button
                  type="button"
                  onClick={() => {
                    setRightPanelOpen(true);
                    handleSelectRightTab('handout');
                  }}
                  title={`点击同屏打开配套讲义：${boundHandout.title}`}
                  className="hidden shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 lg:inline-flex"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <BookOpen className="h-3 w-3" strokeWidth={2} />
                  <span className="max-w-[140px] truncate">讲义：{boundHandout.title}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {selectedResource && (
            <button
              type="button"
              onClick={() => openEditModal(selectedResource)}
              className="cabin-tool-btn"
              title="修改资料名称、关联目标、外挂字幕或重新定位路径"
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={2} />
              <span className="hidden sm:inline">资料设置</span>
            </button>
          )}

          <button
            type="button"
            data-tour="cabin-import-btn"
            onClick={() =>
              openAddModal(
                libraryFilter === 'web'
                  ? 'web'
                  : libraryFilter === 'pdf'
                    ? 'pdf'
                    : 'video',
              )
            }
            className="cabin-tool-btn cabin-tool-btn-primary"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            <span>导入资料</span>
          </button>

          <button
            type="button"
            onClick={() => setRightPanelOpen((prev) => !prev)}
            title={rightPanelOpen ? '收起右侧伴学栏' : '展开右侧伴学栏'}
            className="cabin-tool-btn"
          >
            {rightPanelOpen ? (
              <PanelRightClose className="h-4 w-4" strokeWidth={2} />
            ) : (
              <PanelRightOpen className="h-4 w-4" strokeWidth={2} />
            )}
            <span>
              {rightPanelOpen
                ? '收起侧栏'
                : selectedResource?.resource_type === 'video'
                  ? '讲义与助教'
                  : '笔记与助教'}
            </span>
          </button>
        </div>
      </div>

      {/* ==================== 三栏核心工作区 ==================== */}
      <div ref={workspaceBodyRef} className="cabin-workspace-body">
        {/* -------- 左栏：可折叠本地资料库 -------- */}
        {libraryOpen && (
          <aside
            data-tour="cabin-resource-list"
            className="cabin-library-rail cabin-reveal"
            aria-label="本地学习资料库"
          >
            {/* 筛选分段条（全部 / 视频 / PDF / 网页） */}
            <div
              className="flex flex-col gap-2 p-3"
              style={{ borderBottom: '1px solid var(--border-subtle)' }}
            >
              <div
                className="grid grid-cols-4 gap-1 p-0.5"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {(
                  [
                    { id: 'all', label: '全部' },
                    { id: 'video', label: '视频' },
                    { id: 'pdf', label: 'PDF' },
                    { id: 'web', label: '网页' },
                  ] as const
                ).map((tab) => {
                  const active = libraryFilter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setLibraryFilter(tab.id)}
                      className="cursor-pointer whitespace-nowrap py-1 text-[length:var(--font-size-xs)] font-semibold transition-all"
                      style={{
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                        color: active ? 'var(--accent)' : 'var(--text-secondary)',
                        boxShadow: active ? 'var(--shadow-xs)' : 'none',
                      }}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 资料列表 */}
            <div className="flex-1 overflow-y-auto p-2.5">
              {loadingLibrary ? (
                <div
                  className="flex h-36 items-center justify-center gap-2 text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <RefreshCw className="h-4 w-4 animate-spin" />
                  <span>正在加载资料库…</span>
                </div>
              ) : libraryError ? (
                <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
                  <p className="text-[length:var(--font-size-xs)]" style={{ color: 'var(--status-bad)' }}>
                    {libraryError}
                  </p>
                  <button
                    type="button"
                    onClick={() => void fetchLibraryAndGoals()}
                    className="cabin-tool-btn"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新加载</span>
                  </button>
                </div>
              ) : filteredResources.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-3 py-10 text-center">
                  <BookOpen
                    className="h-7 w-7"
                    style={{ color: 'var(--text-muted)', opacity: 0.65 }}
                    strokeWidth={1.6}
                  />
                  <p className="text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-secondary)' }}>
                    {libraryFilter === 'all'
                      ? '还没有登记学习资料'
                      : libraryFilter === 'web'
                        ? '暂无网页课程资料'
                        : `暂无${libraryFilter === 'video' ? '视频' : 'PDF'}资料`}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      openAddModal(libraryFilter === 'all' ? 'video' : libraryFilter)
                    }
                    className="cabin-tool-btn cabin-tool-btn-primary mt-1"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{libraryFilter === 'web' ? '添加第一门网页课' : '添加第一份资料'}</span>
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredResources.map((item) => {
                    const active = item.id === selectedId;
                    const percent = computeResourcePercent(item);
                    const isConfirmingDel = confirmDeleteId === item.id;

                    return (
                      <div
                        key={item.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedId(item.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedId(item.id);
                          }
                        }}
                        className={`cabin-resource-card flex cursor-pointer flex-col gap-2 p-2.5 text-left ${
                          active ? 'cabin-resource-card-active' : ''
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-start gap-2">
                            <span
                              className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: active
                                  ? 'var(--bg-surface-elevated)'
                                  : 'var(--bg-surface-subtle)',
                                color: 'var(--accent)',
                              }}
                            >
                              {item.resource_type === 'web' ? (
                                <Globe className="h-3.5 w-3.5" strokeWidth={2} />
                              ) : item.resource_type === 'pdf' ? (
                                <FileText className="h-3.5 w-3.5" strokeWidth={2} />
                              ) : (
                                <Film className="h-3.5 w-3.5" strokeWidth={2} />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div
                                className="line-clamp-2 text-[length:var(--font-size-xs)] font-semibold leading-snug"
                                style={{ color: 'var(--text-primary)' }}
                                title={item.title}
                              >
                                {item.title}
                              </div>
                            </div>
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-0.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              title="编辑或重新定位路径"
                              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <Pencil className="h-3 w-3" strokeWidth={2} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmDeleteId(isConfirmingDel ? null : item.id)
                              }
                              title="从学习舱移除书签（不删磁盘原文件）"
                              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={2} />
                            </button>
                          </div>
                        </div>

                        {/* 删除二次确认（强调绝不删除原文件） */}
                        {isConfirmingDel && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="flex flex-col gap-1.5 p-2 text-[11px]"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: 'var(--status-bad-soft)',
                              border: '1px solid var(--status-bad-border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <span>
                              {item.resource_type === 'web'
                                ? '将移除该网页课程书签与笔记，确认移除？'
                                : '仅移除书签与笔记，绝不删除硬盘原文件，确认移除？'}
                            </span>
                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-0.5"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteResource(item)}
                                className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-0.5 font-semibold"
                                style={{
                                  borderRadius: 'var(--radius-xs)',
                                  backgroundColor: 'var(--status-bad)',
                                  color: 'var(--text-on-accent)',
                                }}
                              >
                                确认移除
                              </button>
                            </div>
                          </div>
                        )}

                        {/* 文件丢失温润提醒 + 一键重新定位（仅本地视频/PDF 生效） */}
                        {item.resource_type !== 'web' && !item.file_exists && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="flex items-center justify-between gap-2 px-2 py-1 text-[11px]"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: 'var(--status-off-soft)',
                              border: '1px solid var(--status-off-border)',
                              color: 'var(--status-off)',
                            }}
                          >
                            <span className="inline-flex items-center gap-1 font-medium">
                              <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={2} />
                              <span>原文件已移动</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap font-semibold underline underline-offset-2"
                            >
                              <FolderSearch className="h-3 w-3" />
                              <span>重新定位</span>
                            </button>
                          </div>
                        )}

                        {/* 进度条 + 元数据底行 */}
                        <div className="flex flex-col gap-1">
                          {item.resource_type !== 'web' && (
                            <div
                              className="h-1 w-full overflow-hidden"
                              style={{
                                borderRadius: 'var(--radius-pill)',
                                backgroundColor: 'var(--bg-surface-subtle)',
                              }}
                            >
                              <div
                                className="h-full transition-all duration-200"
                                style={{
                                  width: `${percent}%`,
                                  backgroundColor: 'var(--accent)',
                                }}
                              />
                            </div>
                          )}

                          <div
                            className="flex items-center justify-between gap-2 text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {item.resource_type === 'web' ? (
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="truncate font-mono"
                                  title={item.source_path}
                                >
                                  {extractWebDomain(item.source_path)}
                                </span>
                                {item.purify_css.trim() && (
                                  <span
                                    className="shrink-0 px-1 py-0.2 text-[10px] font-medium"
                                    style={{
                                      borderRadius: 'var(--radius-xs)',
                                      backgroundColor: 'var(--status-on-soft)',
                                      color: 'var(--status-on)',
                                    }}
                                  >
                                    净化
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="truncate font-mono">
                                {formatResourceProgress(item)}
                              </span>
                            )}
                            <div className="flex shrink-0 items-center gap-2">
                              {item.goal_title && (
                                <span
                                  className="inline-flex items-center gap-1"
                                  title={`关联目标：${item.goal_title}`}
                                >
                                  <span
                                    className="h-2 w-2 rounded-full"
                                    style={{
                                      backgroundColor: item.goal_color || 'var(--accent)',
                                    }}
                                  />
                                </span>
                              )}
                              <span
                                className="inline-flex items-center gap-0.5 font-mono"
                                title={`共 ${item.note_count} 条笔记`}
                              >
                                <NotebookPen className="h-3 w-3" strokeWidth={1.8} />
                                <span>{item.note_count}</span>
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* -------- 中栏：视频 / PDF 原生沉浸主舞台 -------- */}
        <section
          data-tour="cabin-stage"
          className="cabin-stage-pane"
          aria-label="学习舱播放与阅读主舞台"
        >
          {!selectedResource ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 py-12 text-center">
              <div
                className="flex h-16 w-16 items-center justify-center"
                style={{
                  borderRadius: 'var(--radius-xl)',
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <MonitorPlay className="h-8 w-8" strokeWidth={1.7} />
              </div>
              <div className="max-w-md">
                <h2 className="m-0 text-[length:var(--font-size-title)] font-bold">
                  欢迎进入个人离线学习舱
                </h2>
                <p
                  className="mt-2 text-[length:var(--font-size-sm)] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  零拷贝直读本机视频课程与 PDF 教材，并支持登记网页课程开启「学习版 Via」净化双屏伴学；随时记笔记，遇到难点一键发问。
                </p>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => openAddModal('video')}
                  className="cabin-tool-btn cabin-tool-btn-primary px-4 py-2 text-[length:var(--font-size-sm)]"
                >
                  <Film className="h-4 w-4" strokeWidth={2} />
                  <span>导入本地视频课程</span>
                </button>
                <button
                  type="button"
                  onClick={() => openAddModal('pdf')}
                  className="cabin-tool-btn px-4 py-2 text-[length:var(--font-size-sm)]"
                >
                  <FileText className="h-4 w-4" strokeWidth={2} />
                  <span>导入本地 PDF 教材</span>
                </button>
                <button
                  type="button"
                  onClick={() => openAddModal('web')}
                  className="cabin-tool-btn px-4 py-2 text-[length:var(--font-size-sm)]"
                >
                  <Globe className="h-4 w-4" strokeWidth={2} />
                  <span>添加网页课程</span>
                </button>
              </div>
            </div>
          ) : selectedResource.resource_type === 'web' ? (
            <WebCabinStage
              resource={selectedResource}
              onResourceUpdated={handleProgressSynced}
              onNoteCreated={handleWebNoteCreated}
              onEditResource={openEditModal}
              onToast={showToast}
            />
          ) : selectedResource.resource_type === 'pdf' ? (
            <PdfCabinViewer
              resource={selectedResource}
              seekSignal={seekSignal}
              shortcutsDisabled={modalOpen || summaryModalMode !== 'closed'}
              onOpenFullSummary={handleOpenFullSummary}
              hasSummaryCache={Boolean(summaryCache)}
              summaryRunning={Boolean(summaryProgress)}
              onProgressSynced={handleProgressSynced}
              onAnchorChange={setLiveAnchor}
              onTakeNoteAt={handleTakeNoteAt}
              onAttachVisual={handleAttachVisual}
              onRelocateFile={openEditModal}
              onToast={showToast}
            />
          ) : (
            <VideoCabinPlayer
              key={`${selectedResource.id}-${subtitleRefreshSeq}`}
              resource={selectedResource}
              seekSignal={seekSignal}
              shortcutsDisabled={modalOpen || summaryModalMode !== 'closed'}
              storyboardPreset={storyboardPreset}
              storyboardProgress={storyboardProgress}
              onOpenFullSummary={handleOpenFullSummary}
              hasSummaryCache={Boolean(summaryCache)}
              summaryRunning={Boolean(summaryProgress)}
              onDurationChange={setVideoDuration}
              onProgressSynced={handleProgressSynced}
              onAnchorChange={setLiveAnchor}
              onTakeNoteAt={handleTakeNoteAt}
              onAttachVisual={handleAttachVisual}
              onRequestStoryboard={(anchorTime, dur) => {
                void runStoryboardBuild(anchorTime, dur, storyboardPreset);
              }}
              onCancelStoryboard={handleCancelStoryboard}
              onRelocateFile={openEditModal}
              onToast={showToast}
            />
          )}
        </section>

        {/* -------- 中右分屏垂直拖拽调宽手柄（仅桌面横排生效） -------- */}
        {rightPanelOpen && selectedResource && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整右侧伴学栏宽度（双击恢复默认宽度）"
            title="左右拖拽调整分屏比例（双击恢复默认宽度）"
            onMouseDown={handleStartResize}
            onDoubleClick={() => commitSideWidth(DEFAULT_SIDE_WIDTH, true)}
            className={`cabin-resize-handle ${isResizingSide ? 'cabin-resize-handle-active' : ''}`}
          >
            <div className="cabin-resize-handle-bar" />
          </div>
        )}

        {/* -------- 右栏：可折叠、可调宽「配套讲义 + 笔记 + 视觉助教」多页签面板 -------- */}
        {rightPanelOpen && selectedResource && (
          <aside
            data-tour="cabin-side-panel"
            className="cabin-side-panel cabin-reveal"
            style={{ '--cabin-side-width': `${sidePanelWidth}px` } as CSSProperties}
            aria-label="配套讲义、笔记与视觉助教面板"
          >
            {/* 动态页签头部：视频显示 3 页签（配套讲义 | 笔记 | 视觉助教），PDF 显示 2 页签 */}
            <div
              role="tablist"
              aria-label="学习舱右侧面板切换"
              className={`grid gap-1 p-2 ${
                selectedResource.resource_type === 'video' ? 'grid-cols-3' : 'grid-cols-2'
              }`}
              style={{
                borderBottom: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface)',
              }}
            >
              {selectedResource.resource_type === 'video' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'handout'}
                  onClick={() => handleSelectRightTab('handout')}
                  className="inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap px-1 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor:
                      rightTab === 'handout' ? 'var(--accent-soft)' : 'transparent',
                    border: `1px solid ${rightTab === 'handout' ? 'var(--accent-border)' : 'transparent'}`,
                    color: rightTab === 'handout' ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <BookOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>配套讲义</span>
                  {boundHandout && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--status-on)' }}
                      title={`已绑定：${boundHandout.title}`}
                    />
                  )}
                </button>
              )}

              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'notes'}
                onClick={() => handleSelectRightTab('notes')}
                className="inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap px-1 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor:
                    rightTab === 'notes' ? 'var(--accent-soft)' : 'transparent',
                  border: `1px solid ${rightTab === 'notes' ? 'var(--accent-border)' : 'transparent'}`,
                  color: rightTab === 'notes' ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <NotebookPen className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span>笔记</span>
                <span
                  className="shrink-0 px-1.5 py-0.2 font-mono text-[10.5px]"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {notes.length}
                </span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'ai'}
                onClick={() => handleSelectRightTab('ai')}
                className="inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap px-1 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor:
                    rightTab === 'ai' ? 'var(--accent-soft)' : 'transparent',
                  border: `1px solid ${rightTab === 'ai' ? 'var(--accent-border)' : 'transparent'}`,
                  color: rightTab === 'ai' ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span>视觉助教</span>
                {(visualAttachment || summaryCache) && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{
                      backgroundColor: visualAttachment ? 'var(--accent)' : 'var(--status-on)',
                    }}
                    title={visualAttachment ? '已附带待提问画面' : '已有本课全篇总结'}
                  />
                )}
              </button>
            </div>

            {/* 配套 PDF 讲义页签（仅视频模式常驻挂载，切页不丢讲义渲染与阅读页码） */}
            {selectedResource.resource_type === 'video' && (
              <div
                role="tabpanel"
                aria-hidden={rightTab !== 'handout'}
                className={rightTab === 'handout' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
              >
                <CabinHandoutPanel
                  videoResource={selectedResource}
                  handout={boundHandout}
                  loading={handoutLoading}
                  pdfResources={pdfResources}
                  handoutPage={handoutPage}
                  onBindHandout={handleBindHandout}
                  onImportAndBindPdf={handleImportAndBindPdf}
                  onHandoutProgressSynced={handleHandoutProgressSynced}
                  onHandoutPageChange={setHandoutPage}
                  onAttachVisual={handleAttachVisualFromHandout}
                  onRelocateHandout={openEditModal}
                  onToast={showToast}
                />
              </div>
            )}

            {/* 保持笔记与视觉助教常驻挂载，切换不丢草稿与助教上下文 */}
            <div
              role="tabpanel"
              aria-hidden={rightTab !== 'notes'}
              className={rightTab === 'notes' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
            >
              <CabinNotesPanel
                resource={selectedResource}
                notes={notes}
                loading={notesLoading}
                liveAnchor={liveAnchor}
                composeRequest={noteComposeRequest}
                onJumpTo={handleJumpTo}
                onNotesChanged={handleNotesChanged}
                onReflectionCreated={onDataChanged}
                onToast={showToast}
              />
            </div>

            <div
              role="tabpanel"
              aria-hidden={rightTab !== 'ai'}
              className={`${
                rightTab === 'ai' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'
              } ${selectedResource.resource_type === 'web' ? 'cabin-ai-web-mode' : ''}`}
            >
              <CabinAiPanel
                resource={selectedResource}
                liveAnchor={liveAnchor}
                attachment={visualAttachment}
                attachmentFromHandout={attachmentFromHandout}
                storyboardPreset={storyboardPreset}
                storyboardProgress={storyboardProgress}
                zoomingCellIndex={zoomingCellIndex}
                summaryCache={summaryCache}
                summaryLoading={summaryLoading}
                summaryRunning={Boolean(summaryProgress)}
                boundHandout={boundHandout}
                handoutPage={handoutPage}
                includeHandoutInAsk={includeHandoutInAsk}
                onToggleIncludeHandout={setIncludeHandoutInAsk}
                onOpenFullSummary={handleOpenFullSummary}
                onOpenSummaryReader={() => setSummaryModalMode('reader')}
                onSaveSummaryToNote={handleSaveSummaryToNote}
                onPromoteSummaryToCard={handlePromoteSummaryToCard}
                onClearSummaryCache={handleClearSummaryCache}
                onClearAttachment={() => {
                  setVisualAttachment(null);
                  setAttachmentFromHandout(false);
                }}
                onSwitchStoryboardPreset={handleSwitchStoryboardPreset}
                onZoomStoryboardCell={(cell) => {
                  void handleZoomStoryboardCell(cell);
                }}
                onJumpTo={handleJumpTo}
                onNoteAppended={handleNoteAppendedFromAi}
                onToast={showToast}
              />
            </div>
          </aside>
        )}
      </div>

      {/* ==================== 全篇课程总结配置 / 进度 / 放大阅读弹窗 ==================== */}
      <FullSummaryModal
        mode={summaryModalMode}
        resource={selectedResource}
        videoDuration={videoDuration}
        boundHandout={boundHandout}
        handoutPage={handoutPage}
        activeGoalSkills={activeGoalSkills}
        summaryCache={summaryCache}
        progress={summaryProgress}
        errorMessage={summaryError}
        onClose={() => setSummaryModalMode('closed')}
        onStartGenerate={(req) => {
          void handleStartFullSummary(req);
        }}
        onCancelGenerate={handleCancelFullSummary}
        onSwitchToGenerate={() => {
          setSummaryError(null);
          setSummaryModalMode('generate');
        }}
        onJumpTo={handleJumpTo}
        onSaveToNote={handleSaveSummaryToNote}
        onPromoteToCard={handlePromoteSummaryToCard}
        onClearCache={handleClearSummaryCache}
      />

      {/* ==================== 添加 / 编辑 / 重新定位资料弹窗 ==================== */}
      <AddResourceModal
        open={modalOpen}
        editingResource={editingResource}
        defaultType={modalDefaultType}
        goals={goals}
        onClose={() => setModalOpen(false)}
        onSaved={handleResourceSaved}
      />
    </div>
  );
}
