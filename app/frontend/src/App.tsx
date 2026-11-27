/**
 * 前端应用根组件（App）。
 *
 * 负责挂载 ThemeProvider（设计令牌皮肤引擎）与 AppProvider（品牌、状态与壳层交互），
 * 并在 `AppWorkspace` 中统一接管：
 * 1. 模块路由切换（`home` 首页大厅与日历 / `goals` 目标与计划 / `copilot` AI 伴学 / `cabin` 学习舱）；
 * 2. 全站专注入口 `handleStartFocus(input?)`（100% 兼容数字热身与携带任务上下文的对象直启）；
 * 3. 全屏沉浸专注工作台（FocusWorkbench）及首页/日历双向刷新信号。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { AppProvider, useApp } from '@/context/AppContext';
import { ThemeProvider, useTheme } from '@/context/ThemeContext';
import { AppBackgroundLayer } from '@/components/shell/AppBackgroundLayer';
import { AppShell } from '@/components/shell/AppShell';
import { FramelessResizeHandles } from '@/components/shell/FramelessResizeHandles';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { Toast } from '@/components/ui/Toast';
import { DockCompanionView } from '@/components/dock/DockCompanionView';
import { TourProvider, useTour } from '@/components/tour/TourContext';
import { SpotlightTourOverlay } from '@/components/tour/SpotlightTourOverlay';
import { resolveSceneIdFromModule } from '@/components/tour/tourRegistry';
import { HomePage } from '@/components/pages/HomePage';
import { GoalsPage } from '@/components/pages/GoalsPage';
import { CopilotPage } from '@/components/pages/CopilotPage';
import { CabinPage } from '@/components/pages/CabinPage';
import { PluginHostView } from '@/components/plugins/PluginHostView';
import {
  FocusWorkbench,
  type FocusTaskContext,
  type FocusWorkbenchMode,
} from '@/components/focus/FocusWorkbench';
import { useDesktopWindow, type DockSide } from '@/utils/desktopBridge';
import type {
  ActiveSessionOut,
  FocusLaunchInput,
  FocusSessionOut,
} from '@/types/api';

/** 壳层与业务模块装配区：统一承接模块切换、全站专注触发入口、沉浸专注工作台与首页联动刷新。 */
function AppWorkspace() {
  const {
    activeModuleId,
    bootstrapping,
    enabledPlugins,
    homeSummary,
    refreshHomeSummary,
    settingsOpen,
    showToast,
  } = useApp();
  const { settings } = useTheme();
  const { notifySceneEntered } = useTour();
  const { isDocked, canDock, enterDockMode, exitDockMode } = useDesktopWindow();

  // 普通浏览器环境下的 380px 贴边伴学条模拟预览态（桌面壳原生贴边时自动让位给真实 isDocked）
  const [previewDocked, setPreviewDocked] = useState<boolean>(false);
  const [previewSide, setPreviewSide] = useState<DockSide>('right');

  useEffect(() => {
    if (isDocked) {
      setPreviewDocked(false);
    }
  }, [isDocked]);

  const dockActive = isDocked || previewDocked;

  // 全屏沉浸专注工作台状态机
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(false);

  // 分场景首次自动新手轻引导（设置窗或专注工作台打开时自动阻断不抢焦点）
  const currentTourScene = useMemo(
    () => resolveSceneIdFromModule(activeModuleId, dockActive),
    [activeModuleId, dockActive],
  );
  const tourBlocked = settingsOpen || workbenchOpen || bootstrapping;

  useEffect(() => {
    notifySceneEntered(currentTourScene, tourBlocked);
  }, [currentTourScene, tourBlocked, notifySceneEntered]);
  const [workbenchMode, setWorkbenchMode] = useState<FocusWorkbenchMode>('setup');
  const [liveSession, setLiveSession] = useState<ActiveSessionOut | null>(null);
  const [focusTaskContext, setFocusTaskContext] = useState<FocusTaskContext | null>(null);
  const [summaryResult, setSummaryResult] = useState<FocusSessionOut | null>(null);
  const [startingFocus, setStartingFocus] = useState<boolean>(false);
  const [endingFocus, setEndingFocus] = useState<boolean>(false);
  const [workbenchError, setWorkbenchError] = useState<string | null>(null);

  // 显式刷新信号（配合 refreshHomeSummary() 双重保障月历圆环、里程碑与单日抽屉同步更新）
  const [homeRefreshSignal, setHomeRefreshSignal] = useState<number>(0);

  // 防止热身一键启动或连续点击造成重复创建会话，并记录已结束会话 ID 避免旧缓存回弹
  const startInFlightRef = useRef<boolean>(false);
  const endInFlightRef = useRef<boolean>(false);
  const closedSessionIdsRef = useRef<Set<number>>(new Set());

  // 当前有效进行中会话：优先采用刚启动返回的会话，兜底同步后端汇总（含刷新恢复），并过滤本次已明确结束的会话
  const remoteActiveSession =
    homeSummary?.active_session &&
    !closedSessionIdsRef.current.has(homeSummary.active_session.id)
      ? homeSummary.active_session
      : null;
  const activeSession = liveSession ?? remoteActiveSession;

  // 若页面刷新后恢复了带 task_id 的活跃会话，或刚结算进入收工态，尽量保留并匹配任务与目标标题徽标
  const resolvedTaskContext = useMemo<FocusTaskContext | null>(() => {
    const targetTaskId =
      activeSession?.task_id ??
      (workbenchMode === 'summary' ? summaryResult?.task_id : null) ??
      null;

    if (focusTaskContext) {
      if (targetTaskId == null || targetTaskId === focusTaskContext.taskId) {
        return focusTaskContext;
      }
    }
    if (targetTaskId == null) return null;

    const matchedToday = homeSummary?.today_tasks?.find(
      (item) => item.id === targetTaskId,
    );
    if (matchedToday) {
      return {
        taskId: matchedToday.id,
        taskTitle: matchedToday.title,
        goalTitle: matchedToday.goal_title || undefined,
      };
    }

    const hint = homeSummary?.resume_hint;
    if (hint && hint.task_id === targetTaskId) {
      return {
        taskId: hint.task_id,
        taskTitle: hint.task_title,
        goalTitle: hint.goal_title || undefined,
      };
    }

    return null;
  }, [focusTaskContext, activeSession, workbenchMode, summaryResult, homeSummary]);

  /**
   * 统一调用 `POST /api/focus/start` 开启新专注会话，立即切入进行态并刷新首页汇总。
   * @param plannedMins 计划专注分钟数
   * @param options 关联任务 ID 与是否免准备一键直启配置
   */
  const startFocusSession = useCallback(
    async (
      plannedMins: number,
      options: {
        taskId?: number | null;
        openDirectlyFromLobby?: boolean;
        openWorkbench?: boolean;
      } = {},
    ) => {
      if (startInFlightRef.current) return;
      startInFlightRef.current = true;
      setStartingFocus(true);
      setWorkbenchError(null);

      const shouldOpenWorkbench = options.openWorkbench !== false;

      try {
        const payload = {
          planned_mins: plannedMins,
          ...(options.taskId != null ? { task_id: options.taskId } : {}),
        };
        const created = await api.startFocus(payload);
        closedSessionIdsRef.current.delete(created.id);
        setLiveSession(created);
        setSummaryResult(null);
        if (shouldOpenWorkbench) {
          setWorkbenchMode('active');
          setWorkbenchOpen(true);
        } else {
          showToast(`已开启 ${created.planned_mins} 分钟专注`, 'success');
        }

        // 同步刷新顶栏呼吸态与大厅指标，并递增信号触发日历/抽屉联动
        const latestSummary = await refreshHomeSummary();
        if (latestSummary?.active_session?.id === created.id) {
          setLiveSession(null);
        }
        setHomeRefreshSignal((seq) => seq + 1);
      } catch (error) {
        const message = getFriendlyErrorMessage(
          error,
          '开启专注失败，请确认本地学习服务已启动后重试',
        );
        if (options.openDirectlyFromLobby || !shouldOpenWorkbench) {
          setFocusTaskContext(null);
          showToast(message, 'error');
        } else {
          setWorkbenchError(message);
        }
      } finally {
        startInFlightRef.current = false;
        setStartingFocus(false);
      }
    },
    [refreshHomeSummary, showToast],
  );

  /**
   * 全站唯一专注触发入口（向后兼容数字热身与 Phase 2 任务上下文对象）：
   * 1. 若已存在未结束的 `active_session`（含刷新恢复），无论从何入口点击均直接切入进行态无缝恢复；
   * 2. 若无活动会话且传入数字 `presetMins`（如「先热身 15 分钟」），零摩擦一键调用后端开局；
   * 3. 若无活动会话且传入对象 `{ taskId, presetMins, taskTitle, goalTitle, autoStart }`：
   *    记录当前攻克任务徽标，`autoStart: true` 时直接带 `task_id` 一键开局，否则进入准备态；
   * 4. 若无活动会话且未传参，清空任务上下文并打开全屏准备态。
   */
  const handleStartFocus = useCallback(
    (input?: FocusLaunchInput) => {
      setWorkbenchError(null);

      if (activeSession) {
        if (
          input &&
          typeof input === 'object' &&
          input.taskId != null &&
          input.taskId !== activeSession.task_id
        ) {
          showToast('当前有一段进行中的专注，已为你恢复计时', 'info');
        }
        setSummaryResult(null);
        setWorkbenchMode('active');
        setWorkbenchOpen(true);
        return;
      }

      // 向后兼容：handleStartFocus(15) 一键热身
      if (typeof input === 'number') {
        setFocusTaskContext(null);
        if (Number.isFinite(input) && input > 0) {
          void startFocusSession(Math.round(input), { openDirectlyFromLobby: true });
          return;
        }
      }

      // Phase 2 对象入参：支持携带任务上下文一键续学或预填开局
      if (input && typeof input === 'object') {
        const taskId = input.taskId ?? null;
        const taskTitle = input.taskTitle?.trim() ?? '';
        const goalTitle = input.goalTitle?.trim() ?? '';

        if (taskId != null || taskTitle) {
          setFocusTaskContext({
            taskId,
            taskTitle,
            goalTitle: goalTitle || undefined,
          });
        } else {
          setFocusTaskContext(null);
        }

        if (input.autoStart) {
          const defaultMins = settings?.focus.default_mins ?? 25;
          const mins =
            typeof input.presetMins === 'number' &&
            Number.isFinite(input.presetMins) &&
            input.presetMins > 0
              ? Math.round(input.presetMins)
              : defaultMins;
          void startFocusSession(mins, {
            taskId,
            openDirectlyFromLobby: true,
          });
          return;
        }

        setSummaryResult(null);
        setWorkbenchMode('setup');
        setWorkbenchOpen(true);
        return;
      }

      // 默认：清空任务上下文，进入自由专注准备态
      setFocusTaskContext(null);
      setSummaryResult(null);
      setWorkbenchMode('setup');
      setWorkbenchOpen(true);
    },
    [activeSession, settings?.focus.default_mins, showToast, startFocusSession],
  );

  /** 准备态确认启动（若此前带有任务上下文，自动透传 task_id）。 */
  const handleConfirmSetupStart = useCallback(
    (plannedMins: number) => {
      void startFocusSession(plannedMins, {
        taskId: focusTaskContext?.taskId ?? null,
        openDirectlyFromLobby: false,
      });
    },
    [focusTaskContext?.taskId, startFocusSession],
  );

  /**
   * 结束当前专注会话：严格遵循 T-06 由后端反算真实时长，
   * 成功后立即刷新 `homeSummary` 并递增 `homeRefreshSignal` 双重联动首页与日历；
   * 进入收工回执态时故意保留任务上下文（后端 `/end` 不做多表 join），
   * 仅在返回大厅或点击「再来一段」时统一清空，确保收工态完整呈现攻克的任务徽标与快捷勾完动作。
   */
  const handleEndSession = useCallback(
    async (
      sessionId: number,
      completed: boolean,
      options: { openSummary?: boolean } = {},
    ): Promise<FocusSessionOut | null> => {
      if (endInFlightRef.current) return null;
      endInFlightRef.current = true;
      setEndingFocus(true);
      setWorkbenchError(null);

      const shouldOpenSummary = options.openSummary !== false;
      const snapshotTaskContext = resolvedTaskContext;

      try {
        const ended = await api.endFocus(sessionId, { completed });
        closedSessionIdsRef.current.add(sessionId);
        setLiveSession(null);

        if (snapshotTaskContext && ended.task_id === snapshotTaskContext.taskId) {
          setFocusTaskContext(snapshotTaskContext);
        } else if (ended.task_id == null) {
          setFocusTaskContext(null);
        }

        await refreshHomeSummary();
        setHomeRefreshSignal((seq) => seq + 1);
        if (shouldOpenSummary) {
          setSummaryResult(ended);
          setWorkbenchMode('summary');
        }
        return ended;
      } catch (error) {
        const message = getFriendlyErrorMessage(
          error,
          '结束专注并结算时长失败，请稍后重试',
        );
        if (shouldOpenSummary) {
          setWorkbenchError(message);
        } else {
          showToast(message, 'error');
        }
        return null;
      } finally {
        endInFlightRef.current = false;
        setEndingFocus(false);
      }
    },
    [refreshHomeSummary, resolvedTaskContext, showToast],
  );

  /** 进入 380px 贴边伴学模式（桌面壳严格核验真实返回值，普通浏览器自动进入窄屏预览）。 */
  const handleEnterDock = useCallback(async () => {
    setWorkbenchOpen(false);
    if (canDock) {
      const state = await enterDockMode({
        width: 380,
        side: 'right',
        alwaysOnTop: true,
      });
      if (!state.docked) {
        setPreviewDocked(true);
        showToast('当前环境暂不支持系统级贴边，已切换为 380px 贴边伴学预览', 'info');
      }
      return;
    }
    setPreviewDocked(true);
  }, [canDock, enterDockMode, showToast]);

  /** 退出贴边伴学模式并恢复主窗口。 */
  const handleExitDock = useCallback(async () => {
    if (isDocked) {
      await exitDockMode();
    }
    setPreviewDocked(false);
  }, [exitDockMode, isDocked]);

  /** 贴边伴学条专用一键开启专注（免全屏弹窗遮挡，保持 380px 伴学连贯）。 */
  const handleDockStartFocus = useCallback(
    (plannedMins: number) => {
      if (activeSession) {
        showToast('当前已有一段进行中的专注会话', 'info');
        return;
      }
      setFocusTaskContext(null);
      void startFocusSession(Math.round(plannedMins), {
        openDirectlyFromLobby: true,
        openWorkbench: false,
      });
    },
    [activeSession, showToast, startFocusSession],
  );

  /** 贴边伴学条专用结束并结算专注会话（复用后端权威反算并同步刷新大厅汇总）。 */
  const handleDockEndFocus = useCallback(
    (sessionId: number, completed: boolean) =>
      handleEndSession(sessionId, completed, { openSummary: false }),
    [handleEndSession],
  );

  /** 收起或关闭全屏专注工作台（进行态仅隐藏覆盖层并保留上下文，准备/回执态关闭则自动清空）。 */
  const handleMinimizeWorkbench = useCallback(() => {
    setWorkbenchError(null);
    setWorkbenchOpen(false);
    if (workbenchMode === 'summary') {
      setSummaryResult(null);
      setFocusTaskContext(null);
    } else if (workbenchMode === 'setup') {
      setFocusTaskContext(null);
    }
  }, [workbenchMode]);

  /** 收工回执态点击「再来一段」，清空上一任务上下文并顺滑切回准备态。 */
  const handleStartAnother = useCallback(() => {
    setWorkbenchError(null);
    setSummaryResult(null);
    setFocusTaskContext(null);
    setWorkbenchMode('setup');
    setWorkbenchOpen(true);
  }, []);

  /** 目标页发生数据变更时递增全局信号，确保切回首页月历里程碑即时同步。 */
  const handleExternalDataChanged = useCallback(() => {
    setHomeRefreshSignal((seq) => seq + 1);
  }, []);

  const renderActiveModule = () => {
    if (activeModuleId.startsWith('mod:')) {
      const targetModId = activeModuleId.slice(4);
      const matchedPlugin = enabledPlugins.find((item) => item.id === targetModId);
      if (matchedPlugin) {
        return <PluginHostView key={matchedPlugin.id} plugin={matchedPlugin} />;
      }
      return (
        <HomePage
          onStartFocus={handleStartFocus}
          refreshSignal={homeRefreshSignal}
        />
      );
    }

    switch (activeModuleId) {
      case 'goals':
        return (
          <GoalsPage
            onStartFocus={handleStartFocus}
            onDataChanged={handleExternalDataChanged}
          />
        );
      case 'copilot':
        return <CopilotPage onDataChanged={handleExternalDataChanged} />;
      case 'cabin':
        return <CabinPage onDataChanged={handleExternalDataChanged} />;
      case 'home':
      default:
        return (
          <HomePage
            onStartFocus={handleStartFocus}
            refreshSignal={homeRefreshSignal}
          />
        );
    }
  };

  if (dockActive) {
    return (
      <>
        <FramelessResizeHandles />
        {isDocked ? (
          <DockCompanionView
            activeSession={activeSession}
            startingFocus={startingFocus}
            endingFocus={endingFocus}
            onStartFocus={handleDockStartFocus}
            onEndFocus={handleDockEndFocus}
            onExitDock={() => {
              void handleExitDock();
            }}
            onDataChanged={handleExternalDataChanged}
          />
        ) : (
          <div
            className={`dock-preview-backdrop ${
              previewSide === 'left'
                ? 'dock-preview-backdrop--left'
                : 'dock-preview-backdrop--right'
            }`}
          >
            <div className="dock-preview-frame">
              <DockCompanionView
                activeSession={activeSession}
                startingFocus={startingFocus}
                endingFocus={endingFocus}
                onStartFocus={handleDockStartFocus}
                onEndFocus={handleDockEndFocus}
                onExitDock={() => {
                  void handleExitDock();
                }}
                previewMode
                previewSide={previewSide}
                onPreviewSideChange={setPreviewSide}
                onDataChanged={handleExternalDataChanged}
              />
            </div>
          </div>
        )}
        <SettingsModal />
        <Toast />
        <SpotlightTourOverlay />
      </>
    );
  }

  return (
    <>
      <AppShell
        onStartFocus={() => handleStartFocus()}
        onEnterDock={() => {
          void handleEnterDock();
        }}
      >
        {renderActiveModule()}
      </AppShell>

      <FocusWorkbench
        open={workbenchOpen}
        mode={workbenchMode}
        session={activeSession}
        taskContext={resolvedTaskContext}
        summaryResult={summaryResult}
        starting={startingFocus}
        ending={endingFocus}
        errorMessage={workbenchError}
        onConfirmStart={handleConfirmSetupStart}
        onEndSession={(sessionId, completed) => {
          void handleEndSession(sessionId, completed);
        }}
        onMinimize={handleMinimizeWorkbench}
        onStartAnother={handleStartAnother}
        onDataChanged={handleExternalDataChanged}
      />
      <SpotlightTourOverlay />
    </>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <AppBackgroundLayer />
      <AppProvider>
        <TourProvider>
          <AppWorkspace />
        </TourProvider>
      </AppProvider>
    </ThemeProvider>
  );
}

export default App;
