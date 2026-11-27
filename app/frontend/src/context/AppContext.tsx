/**
 * 应用全局运行态上下文（AppContext）。
 *
 * 职责：
 * 1. 动态读取 `GET /api/brand` 并同步更新浏览器/桌面窗口标题 `document.title`（严守 N-04 零硬编码软件名）；
 * 2. 维护首页汇总（含 `active_session` 呼吸态）与大模型四态健康灯数据，向 `T1.3` / `T1.4` / `T1.5` 暴露按需刷新方法；
 * 3. 管理侧边栏折叠状态、当前激活模块、设置弹窗开关与页签定位、全局轻提示 Toast。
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
import { api, getFriendlyErrorMessage } from '@/api/client';
import type { ModuleId } from '@/registry/modules';
import type {
  BrandOut,
  BundledSampleOut,
  HomeSummaryOut,
  LlmHealthOut,
  PluginInfoOut,
  PluginListOut,
} from '@/types/api';

export type SettingsTabId = 'appearance' | 'llm' | 'focus' | 'data' | 'plugins';
export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ToastMessage {
  id: number;
  message: string;
  variant: ToastVariant;
}

const SIDEBAR_STORAGE_KEY = 'study_companion_sidebar_collapsed_v1';

/** 后端未连接时的中性兜底品牌文案（不含任何硬编码软件代号，严守 N-04）。 */
const FALLBACK_BRAND: BrandOut = {
  code_name: '',
  display_name: '学习伴侣',
  window_title: '个人沉浸学习空间',
  tagline: '静心专注，稳步前行',
  version: '',
};

function loadInitialSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export interface AppContextValue {
  /** 动态品牌配置（来自 GET /api/brand） */
  brand: BrandOut;
  /** 品牌与基础数据是否已完成首次拉取 */
  bootstrapping: boolean;
  /** 本地后端是否在线可达 */
  backendOnline: boolean;
  /** 后端离线或异常时的中文说明 */
  backendError: string | null;
  /** 首页实时汇总数据（含 active_session） */
  homeSummary: HomeSummaryOut | null;
  /** 大模型四态健康状态 */
  llmHealth: LlmHealthOut | null;
  /** 已安装 MOD 列表（含损坏条目以便在设置中排查） */
  plugins: PluginInfoOut[];
  /** 内置官方示例 MOD 模板列表 */
  bundledSamples: BundledSampleOut[];
  /** 用户 MOD 目录相对展示标签（绝不含本机绝对路径） */
  pluginsDirLabel: string;
  /** 合法且已启用的 MOD 列表（驱动侧栏扩展区与宿主渲染） */
  enabledPlugins: PluginInfoOut[];
  /** 当前激活导航模块 */
  activeModuleId: ModuleId;
  setActiveModuleId: (id: ModuleId) => void;
  /** 侧边栏折叠状态 */
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  /** 设置弹窗开关与当前页签 */
  settingsOpen: boolean;
  settingsTab: SettingsTabId;
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  /** 全局轻提示 */
  toast: ToastMessage | null;
  showToast: (message: string, variant?: ToastVariant) => void;
  dismissToast: () => void;
  /** 刷新接口（供 T1.3 / T1.4 / T1.5 / T3.3 在变更数据后一键同步壳层状态） */
  refreshHomeSummary: () => Promise<HomeSummaryOut | null>;
  refreshLlmHealth: () => Promise<LlmHealthOut | null>;
  refreshPlugins: () => Promise<PluginListOut | null>;
  refreshAll: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [brand, setBrand] = useState<BrandOut>(FALLBACK_BRAND);
  const [bootstrapping, setBootstrapping] = useState<boolean>(true);
  const [backendOnline, setBackendOnline] = useState<boolean>(true);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [homeSummary, setHomeSummary] = useState<HomeSummaryOut | null>(null);
  const [llmHealth, setLlmHealth] = useState<LlmHealthOut | null>(null);
  const [plugins, setPlugins] = useState<PluginInfoOut[]>([]);
  const [bundledSamples, setBundledSamples] = useState<BundledSampleOut[]>([]);
  const [pluginsDirLabel, setPluginsDirLabel] = useState<string>('data/plugins');

  const [activeModuleId, setActiveModuleId] = useState<ModuleId>('home');
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(
    loadInitialSidebarCollapsed,
  );
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('appearance');

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback(
    (message: string, variant: ToastVariant = 'info') => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ id: Date.now(), message, variant });
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, 3600);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // 动态同步窗口标题（严格遵守 N-04 唯一品牌配置真源）
  useEffect(() => {
    if (brand.window_title) {
      document.title = brand.window_title;
    }
  }, [brand.window_title]);

  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarCollapsedState(collapsed);
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
      // 忽略受限环境存储异常
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsedState((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // 忽略受限环境存储异常
      }
      return next;
    });
  }, []);

  const openSettings = useCallback((tab: SettingsTabId = 'appearance') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const refreshHomeSummary = useCallback(async (): Promise<HomeSummaryOut | null> => {
    try {
      const data = await api.getHomeSummary();
      setHomeSummary(data);
      setBackendOnline(true);
      setBackendError(null);
      return data;
    } catch (error) {
      setBackendOnline(false);
      setBackendError(getFriendlyErrorMessage(error));
      return null;
    }
  }, []);

  const refreshLlmHealth = useCallback(async (): Promise<LlmHealthOut | null> => {
    try {
      const data = await api.getLlmHealth();
      setLlmHealth(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  const refreshPlugins = useCallback(async (): Promise<PluginListOut | null> => {
    try {
      const data = await api.getPlugins();
      setPlugins(data.plugins);
      setBundledSamples(data.bundled_samples);
      setPluginsDirLabel(data.plugins_dir_label || 'data/plugins');
      return data;
    } catch {
      return null;
    }
  }, []);

  const enabledPlugins = useMemo(
    () => plugins.filter((item) => item.valid && item.enabled),
    [plugins],
  );

  // 当正在浏览的 MOD 被停用或卸载时，平滑回落到首页，避免残留失效视图
  useEffect(() => {
    if (bootstrapping) return;
    if (!activeModuleId.startsWith('mod:')) return;
    const modId = activeModuleId.slice(4);
    const stillEnabled = enabledPlugins.some((item) => item.id === modId);
    if (!stillEnabled) {
      setActiveModuleId('home');
    }
  }, [activeModuleId, bootstrapping, enabledPlugins]);

  const refreshAll = useCallback(async (): Promise<void> => {
    const [brandRes, summaryRes, llmRes, pluginsRes] = await Promise.allSettled([
      api.getBrand(),
      api.getHomeSummary(),
      api.getLlmHealth(),
      api.getPlugins(),
    ]);

    let anySuccess = false;
    let firstError: string | null = null;

    if (brandRes.status === 'fulfilled') {
      setBrand(brandRes.value);
      anySuccess = true;
    } else {
      firstError = getFriendlyErrorMessage(brandRes.reason);
    }

    if (summaryRes.status === 'fulfilled') {
      setHomeSummary(summaryRes.value);
      anySuccess = true;
    } else if (!firstError) {
      firstError = getFriendlyErrorMessage(summaryRes.reason);
    }

    if (llmRes.status === 'fulfilled') {
      setLlmHealth(llmRes.value);
      anySuccess = true;
    } else if (!firstError) {
      firstError = getFriendlyErrorMessage(llmRes.reason);
    }

    // MOD 扫描静默容错：失败绝不影响主应用在线判定与核心功能
    if (pluginsRes.status === 'fulfilled') {
      setPlugins(pluginsRes.value.plugins);
      setBundledSamples(pluginsRes.value.bundled_samples);
      setPluginsDirLabel(pluginsRes.value.plugins_dir_label || 'data/plugins');
    }

    setBackendOnline(anySuccess);
    setBackendError(anySuccess ? null : firstError);
    setBootstrapping(false);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const value = useMemo<AppContextValue>(
    () => ({
      brand,
      bootstrapping,
      backendOnline,
      backendError,
      homeSummary,
      llmHealth,
      plugins,
      bundledSamples,
      pluginsDirLabel,
      enabledPlugins,
      activeModuleId,
      setActiveModuleId,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      setSettingsTab,
      toast,
      showToast,
      dismissToast,
      refreshHomeSummary,
      refreshLlmHealth,
      refreshPlugins,
      refreshAll,
    }),
    [
      brand,
      bootstrapping,
      backendOnline,
      backendError,
      homeSummary,
      llmHealth,
      plugins,
      bundledSamples,
      pluginsDirLabel,
      enabledPlugins,
      activeModuleId,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      settingsOpen,
      settingsTab,
      openSettings,
      closeSettings,
      toast,
      showToast,
      dismissToast,
      refreshHomeSummary,
      refreshLlmHealth,
      refreshPlugins,
      refreshAll,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

/** 读取与操作应用全局壳层状态（品牌、汇总、模型灯、侧边栏、设置弹窗、轻提示）的 Hook。 */
export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp 必须在 AppProvider 内部使用');
  }
  return ctx;
}
