/**
 * 分场景新手引导状态管理上下文（TourContext）。
 *
 * 职责：
 * 1. 纯前端持久化已看过场景记录于 `localStorage`（key: `ai_study_tour_seen_v1`），零后端依赖；
 * 2. 统一管理当前激活场景、步骤索引、纯内存演示态键值 `activeDemoKey`；
 * 3. 提供首次进入延迟 450ms 自动轻提示（受阻断条件保护，绝不与设置窗或全屏专注台抢焦点），
 *    以及右上角 `?` 按当前页精准重播与设置页一键重置能力。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AUTO_TOUR_SCENE_IDS,
  TOUR_SCENES,
  TOUR_STORAGE_KEY,
  type TourSceneConfig,
  type TourSceneId,
  type TourStep,
} from '@/components/tour/tourRegistry';

const AUTO_TRIGGER_DELAY_MS = 450;

function loadSeenScenes(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(TOUR_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (val === true) {
        clean[key] = true;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveSeenScenes(seen: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(TOUR_STORAGE_KEY, JSON.stringify(seen));
  } catch {
    // 受限存储环境静默降级为纯内存
  }
}

export interface TourContextValue {
  /** 当前正在播放的场景 ID（无引导进行时为 null） */
  activeSceneId: TourSceneId | null;
  /** 当前场景配置 */
  activeScene: TourSceneConfig | null;
  /** 当前步骤索引（从 0 开始） */
  stepIndex: number;
  /** 当前步骤配置 */
  activeStep: TourStep | null;
  /** 当前步骤携带的纯内存演示态键（非演示步骤为 null） */
  activeDemoKey: string | null;
  /** 已看过场景字典（持久化于 localStorage） */
  seenScenes: Record<string, boolean>;
  /** 5 个核心自动场景中已看过的数量 */
  seenAutoCount: number;
  /** 核心自动场景总数（5） */
  totalAutoCount: number;
  /** 手动启动或重播指定场景教程 */
  startTour: (sceneId: TourSceneId) => void;
  /** 前进一步（若已在最后一步则自动完成并记为已看） */
  nextStep: () => void;
  /** 返回上一步 */
  prevStep: () => void;
  /** 关闭当前引导（默认将该场景记为已看，绝不反复打扰） */
  closeTour: (markSeen?: boolean) => void;
  /** 清空全部已看记录，重新允许各场景首次自动轻引导 */
  resetAllSeenTours: () => void;
  /** 页面切换或阻断状态变更时由 AppWorkspace 调用，按规则延迟 450ms 自动触发首次引导 */
  notifySceneEntered: (sceneId: TourSceneId, blocked: boolean) => void;
}

const TourContext = createContext<TourContextValue | null>(null);

export function TourProvider({ children }: { children: ReactNode }) {
  const [activeSceneId, setActiveSceneId] = useState<TourSceneId | null>(null);
  const [stepIndex, setStepIndex] = useState<number>(0);
  const [seenScenes, setSeenScenes] = useState<Record<string, boolean>>(loadSeenScenes);

  const autoTimerRef = useRef<number | null>(null);
  const activeSceneIdRef = useRef<TourSceneId | null>(activeSceneId);
  activeSceneIdRef.current = activeSceneId;
  const seenScenesRef = useRef<Record<string, boolean>>(seenScenes);
  seenScenesRef.current = seenScenes;

  const clearAutoTimer = useCallback(() => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAutoTimer();
    };
  }, [clearAutoTimer]);

  const markSceneSeen = useCallback((sceneId: TourSceneId) => {
    setSeenScenes((prev) => {
      if (prev[sceneId]) return prev;
      const next = { ...prev, [sceneId]: true };
      seenScenesRef.current = next;
      saveSeenScenes(next);
      return next;
    });
  }, []);

  const startTour = useCallback(
    (sceneId: TourSceneId) => {
      clearAutoTimer();
      const scene = TOUR_SCENES[sceneId];
      if (!scene || scene.steps.length === 0) return;
      activeSceneIdRef.current = sceneId;
      setActiveSceneId(sceneId);
      setStepIndex(0);
    },
    [clearAutoTimer],
  );

  const closeTour = useCallback(
    (markSeen = true) => {
      clearAutoTimer();
      const currentId = activeSceneIdRef.current;
      if (markSeen && currentId) {
        markSceneSeen(currentId);
      }
      activeSceneIdRef.current = null;
      setActiveSceneId(null);
      setStepIndex(0);
    },
    [clearAutoTimer, markSceneSeen],
  );

  const nextStep = useCallback(() => {
    const currentId = activeSceneIdRef.current;
    if (!currentId) return;
    const scene = TOUR_SCENES[currentId];
    if (!scene) {
      closeTour(true);
      return;
    }
    setStepIndex((prev) => {
      if (prev + 1 < scene.steps.length) {
        return prev + 1;
      }
      markSceneSeen(currentId);
      activeSceneIdRef.current = null;
      setActiveSceneId(null);
      return 0;
    });
  }, [closeTour, markSceneSeen]);

  const prevStep = useCallback(() => {
    setStepIndex((prev) => (prev > 0 ? prev - 1 : 0));
  }, []);

  const resetAllSeenTours = useCallback(() => {
    clearAutoTimer();
    seenScenesRef.current = {};
    setSeenScenes({});
    saveSeenScenes({});
  }, [clearAutoTimer]);

  const notifySceneEntered = useCallback(
    (sceneId: TourSceneId, blocked: boolean) => {
      clearAutoTimer();

      // 若用户切换了页面或切入/退出贴边，收起旧场景残留的引导，避免高亮框错位
      if (activeSceneIdRef.current !== null && activeSceneIdRef.current !== sceneId) {
        activeSceneIdRef.current = null;
        setActiveSceneId(null);
        setStepIndex(0);
      }

      if (blocked) return;
      if (sceneId === 'mod') return;

      const scene = TOUR_SCENES[sceneId];
      if (!scene || !scene.autoOnFirstVisit || scene.steps.length === 0) return;
      if (activeSceneIdRef.current !== null) return;
      if (seenScenesRef.current[sceneId]) return;

      autoTimerRef.current = window.setTimeout(() => {
        autoTimerRef.current = null;
        if (activeSceneIdRef.current !== null) return;
        if (seenScenesRef.current[sceneId]) return;
        activeSceneIdRef.current = sceneId;
        setActiveSceneId(sceneId);
        setStepIndex(0);
      }, AUTO_TRIGGER_DELAY_MS);
    },
    [clearAutoTimer],
  );

  const activeScene = activeSceneId ? TOUR_SCENES[activeSceneId] ?? null : null;
  const activeStep =
    activeScene && stepIndex >= 0 && stepIndex < activeScene.steps.length
      ? activeScene.steps[stepIndex]
      : null;
  const activeDemoKey = activeStep?.demoKey ?? null;

  const seenAutoCount = useMemo(
    () => AUTO_TOUR_SCENE_IDS.filter((id) => Boolean(seenScenes[id])).length,
    [seenScenes],
  );

  const value = useMemo<TourContextValue>(
    () => ({
      activeSceneId,
      activeScene,
      stepIndex,
      activeStep,
      activeDemoKey,
      seenScenes,
      seenAutoCount,
      totalAutoCount: AUTO_TOUR_SCENE_IDS.length,
      startTour,
      nextStep,
      prevStep,
      closeTour,
      resetAllSeenTours,
      notifySceneEntered,
    }),
    [
      activeSceneId,
      activeScene,
      stepIndex,
      activeStep,
      activeDemoKey,
      seenScenes,
      seenAutoCount,
      startTour,
      nextStep,
      prevStep,
      closeTour,
      resetAllSeenTours,
      notifySceneEntered,
    ],
  );

  return <TourContext.Provider value={value}>{children}</TourContext.Provider>;
}

/** 读取与控制分场景新手引导的 Hook。 */
export function useTour(): TourContextValue {
  const ctx = useContext(TourContext);
  if (!ctx) {
    throw new Error('useTour 必须在 TourProvider 内部使用');
  }
  return ctx;
}
