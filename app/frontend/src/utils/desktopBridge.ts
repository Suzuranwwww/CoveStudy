/**
 * PyWebView 无边框桌面窗口桥接模块（desktopBridge）。
 *
 * 职责与核心约束：
 * 1. 与后端 `app/desktop_launcher.py` 的 `WindowControlApi` 全部 17 个公开方法及 5 字段状态
 *    （`frameless` / `maximized` / `docked` / `dock_side` / `always_on_top`）严格 1:1 对齐；
 * 2. 以单例外部状态源向全站组件（App / AppShell / Sidebar / TopBar / DockCompanionView /
 *    WebCabinStage / FocusWorkbench）提供同步的 `useDesktopWindow()` Hook；
 * 3. 严格执行「零双按钮铁律」与「状态真实性铁律」：
 *    - 普通浏览器及降级窗中 `isFramelessDesktop` 恒为 `false`，绝不渲染自定义窗口控制按钮；
 *    - 调用 `enterDockMode` / `exitDockMode` / `setAlwaysOnTop` 后，一律仅以返回值中的真实状态
 *      更新本地快照，绝不乐观假设成功；
 * 4. 提供带 4px 防误触阈值的拖拽/双击事件构造器，既保留双击空白最大化的 100% 稳定触发，
 *    又能在拖动瞬间交由 Win32 原生 60/144fps 接管，同时绝不吞掉按钮与输入框点击。
 */

import { useCallback, useSyncExternalStore } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

export type WindowResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export type LocalFilePickKind = 'video' | 'pdf' | 'subtitle';
export type DockSide = 'left' | 'right';

export interface DesktopWindowState {
  frameless: boolean;
  maximized: boolean;
  docked: boolean;
  dock_side: DockSide;
  always_on_top: boolean;
}

export interface DockModeOptions {
  /** 贴边伴学条宽度（像素，默认 380，后端安全夹紧于 340~520） */
  width?: number;
  /** 贴边方向（默认 `'right'`） */
  side?: DockSide;
  /** 进入贴边后是否置顶（默认 `true`） */
  alwaysOnTop?: boolean;
}

export interface OpenPurifyWindowOptions {
  /** 目标课程网页地址（仅放行 http:// 与 https://） */
  url: string;
  /** 窗口展示标题（桌面壳自动追加「· 学习版 Via」） */
  title?: string;
  /** 注入的净化 CSS 规则（为空表示不注入净化） */
  purifyCss?: string;
  /** 关联的学习资料 ID（供伴学条同步定位当前网页课） */
  resourceId?: number | null;
  /** 是否一键同步进入右侧贴边伴学并无缝左右并排 */
  alignWithDock?: boolean;
}

export interface PurifyWindowState {
  open: boolean;
  url: string;
  title: string;
  purify_enabled: boolean;
  resource_id: number | null;
}

export interface OpenPurifyWindowResult extends PurifyWindowState {
  ok: boolean;
  error: string;
}

export interface ApplyPurifyCssResult {
  ok: boolean;
  open: boolean;
  purify_enabled: boolean;
}

export interface ClosePurifyWindowResult {
  ok: boolean;
  open: boolean;
}

/** 桌面壳枚举到的可绑定外部软件顶层窗口条目。 */
export interface ExternalWindowEntry {
  hwnd: number;
  title: string;
  process_name: string;
  pid: number;
}

/** 外部软件无感并排结果（成功判定严格认 `ok === true`）。 */
export interface SnapExternalWindowResult {
  ok: boolean;
  target_hwnd: number;
  dock_state: DesktopWindowState;
  error: string;
}

/** 外部软件抓窗截屏结果（已内置长边 ≤ 1280px JPEG 压缩与纯黑防截屏拦截）。 */
export interface CaptureExternalWindowResult {
  ok: boolean;
  target_hwnd: number;
  black_screen_blocked: boolean;
  data_url: string;
  width: number;
  height: number;
  size_kb: number;
  error: string;
}

/** `window.pywebview.api` 全部 17 个公开方法强类型声明（严格对齐 `WindowControlApi`）。 */
export interface PyWebViewWindowApi {
  // 原有 7 个基础窗口控制与原生选文件方法
  get_state?: () => Promise<Partial<DesktopWindowState>> | Partial<DesktopWindowState>;
  minimize?: () => Promise<boolean> | boolean;
  toggle_maximize?: () => Promise<{ maximized?: boolean }> | { maximized?: boolean };
  start_drag?: () => Promise<boolean> | boolean;
  start_resize?: (edge: WindowResizeEdge) => Promise<boolean> | boolean;
  close?: () => Promise<boolean> | boolean;
  pick_local_file?: (
    kind?: LocalFilePickKind,
  ) => Promise<{ path?: string | null }> | { path?: string | null };

  // 新增 3 个贴边伴学方法
  enter_dock_mode?: (
    width?: number,
    side?: DockSide,
    always_on_top?: boolean,
  ) => Promise<Partial<DesktopWindowState>> | Partial<DesktopWindowState>;
  exit_dock_mode?: () => Promise<Partial<DesktopWindowState>> | Partial<DesktopWindowState>;
  set_always_on_top?: (
    enabled: boolean,
  ) => Promise<Partial<DesktopWindowState>> | Partial<DesktopWindowState>;

  // 新增 4 个单实例 WebView2 净化学习窗方法
  open_purify_window?: (
    url: string,
    title?: string,
    purify_css?: string,
    resource_id?: number | null,
    align_with_dock?: boolean,
  ) => Promise<Partial<OpenPurifyWindowResult>> | Partial<OpenPurifyWindowResult>;
  apply_purify_css?: (
    css: string,
  ) => Promise<Partial<ApplyPurifyCssResult>> | Partial<ApplyPurifyCssResult>;
  close_purify_window?: () =>
    | Promise<Partial<ClosePurifyWindowResult>>
    | Partial<ClosePurifyWindowResult>;
  get_purify_window_state?: () =>
    | Promise<Partial<PurifyWindowState>>
    | Partial<PurifyWindowState>;

  // 新增 3 个外部软件无感并排与抓窗截屏方法（第 15~17 个公开方法）
  list_external_windows?: () =>
    | Promise<Array<Partial<ExternalWindowEntry>>>
    | Array<Partial<ExternalWindowEntry>>;
  snap_external_window?: (
    target_hwnd: number,
    dock_side?: DockSide,
    dock_width?: number,
  ) => Promise<Partial<SnapExternalWindowResult>> | Partial<SnapExternalWindowResult>;
  capture_external_window?: (
    target_hwnd: number,
  ) => Promise<Partial<CaptureExternalWindowResult>> | Partial<CaptureExternalWindowResult>;
}

interface PyWebViewGlobal {
  api?: PyWebViewWindowApi;
  platform?: string;
}

declare global {
  interface Window {
    pywebview?: PyWebViewGlobal;
  }
}

export interface UseDesktopWindowResult {
  /** 是否运行在已启用无边框桥接的 PyWebView 桌面壳内（普通浏览器恒为 false） */
  isFramelessDesktop: boolean;
  /** 当前窗口是否处于工作区最大化态 */
  isMaximized: boolean;
  /** 当前主窗口是否处于 380px 系统级贴边伴学态 */
  isDocked: boolean;
  /** 贴边伴学方向（`'left'` 或 `'right'`） */
  dockSide: DockSide;
  /** 当前窗口是否处于系统置顶态 */
  alwaysOnTop: boolean;
  /** 当前环境是否支持桌面壳贴边伴学控制 */
  canDock: boolean;
  /** 当前环境是否支持单实例 WebView2 净化学习窗 */
  canPurifyWindow: boolean;
  /** 当前环境是否支持通用外部软件无感并排与一键抓窗 */
  canSnapExternalWindow: boolean;
  /** 最小化桌面窗口 */
  minimize: () => Promise<boolean>;
  /** 切换工作区最大化 / 还原（不遮挡 Windows 任务栏） */
  toggleMaximize: () => Promise<boolean>;
  /** 优雅关闭桌面窗口 */
  close: () => Promise<boolean>;
  /** 触发操作系统原生零延迟拖动（最大化态会自动平滑还原并跟手拖动） */
  startDrag: () => Promise<boolean>;
  /** 触发操作系统原生八向边缘缩放 */
  startResize: (edge: WindowResizeEdge) => Promise<boolean>;
  /** 当前环境是否支持 PyWebView 原生本地文件选择框（零拷贝选路径） */
  canPickLocalFile: boolean;
  /** 打开操作系统原生文件选择框返回真实磁盘路径；取消或非桌面壳环境返回 null */
  pickLocalFile: (kind?: LocalFilePickKind) => Promise<string | null>;
  /** 进入（或切换左右侧）系统级贴边伴学模式；严格按返回值更新真实状态 */
  enterDockMode: (options?: DockModeOptions) => Promise<DesktopWindowState>;
  /** 退出贴边伴学模式并精准还原大窗原坐标/最大化态；严格按返回值更新真实状态 */
  exitDockMode: () => Promise<DesktopWindowState>;
  /** 切换桌面窗口置顶态；严格按返回值更新真实状态 */
  setAlwaysOnTop: (enabled: boolean) => Promise<DesktopWindowState>;
  /** 打开或复用唯一 WebView2 净化学习窗（共享持久化登录态） */
  openPurifyWindow: (options: OpenPurifyWindowOptions) => Promise<OpenPurifyWindowResult>;
  /** 无刷新热更新净化 CSS（传空串即刻暂停净化并还原原页面） */
  applyPurifyCss: (css: string) => Promise<ApplyPurifyCssResult>;
  /** 关闭净化学习子窗（幂等安全） */
  closePurifyWindow: () => Promise<ClosePurifyWindowResult>;
  /** 查询净化学习子窗实时状态与跳集后的最新真实网址 */
  getPurifyWindowState: () => Promise<PurifyWindowState>;
  /** 实时扫描当前桌面可绑定的外部运行软件顶层窗口列表（绝不写死软件名） */
  listExternalWindows: () => Promise<ExternalWindowEntry[]>;
  /** 将指定外部软件窗口无感并排到伴学条另一侧；严格认 `ok === true` 并同步 `dock_state` */
  snapExternalWindow: (
    hwnd: number,
    dockSide?: DockSide,
    dockWidth?: number,
  ) => Promise<SnapExternalWindowResult>;
  /** 抓取指定外部软件窗口画面（内置纯黑防截屏检测与 ≤ 1280px JPEG 编码） */
  captureExternalWindow: (hwnd: number) => Promise<CaptureExternalWindowResult>;
}

interface DesktopStoreSnapshot {
  isFramelessDesktop: boolean;
  isMaximized: boolean;
  isDocked: boolean;
  dockSide: DockSide;
  alwaysOnTop: boolean;
  canPickLocalFile: boolean;
  canDock: boolean;
  canPurifyWindow: boolean;
  canSnapExternalWindow: boolean;
}

const DOCK_DEFAULT_WIDTH = 380;
const DRAG_THRESHOLD_PX = 4;
const RESIZE_SYNC_DEBOUNCE_MS = 160;
const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, option, label, [role="button"], [contenteditable="true"], [data-no-drag="true"]';

const EMPTY_PURIFY_STATE: PurifyWindowState = {
  open: false,
  url: '',
  title: '',
  purify_enabled: false,
  resource_id: null,
};

let currentSnapshot: DesktopStoreSnapshot = {
  isFramelessDesktop: false,
  isMaximized: false,
  isDocked: false,
  dockSide: 'right',
  alwaysOnTop: false,
  canPickLocalFile: false,
  canDock: false,
  canPurifyWindow: false,
  canSnapExternalWindow: false,
};

const listeners = new Set<() => void>();
let bridgeInitialized = false;
let resizeSyncTimer: number | null = null;

function getPyWebViewApi(): PyWebViewWindowApi | null {
  if (typeof window === 'undefined') return null;
  const api = window.pywebview?.api;
  return api && typeof api === 'object' ? api : null;
}

function normalizeDockSide(raw: unknown, fallback: DockSide = 'right'): DockSide {
  if (raw === 'left') return 'left';
  if (raw === 'right') return 'right';
  return fallback;
}

function snapshotToWindowState(snapshot: DesktopStoreSnapshot): DesktopWindowState {
  return {
    frameless: snapshot.isFramelessDesktop,
    maximized: snapshot.isMaximized,
    docked: snapshot.isDocked,
    dock_side: snapshot.dockSide,
    always_on_top: snapshot.alwaysOnTop,
  };
}

function readCapabilities(
  api: PyWebViewWindowApi | null,
  frameless: boolean,
): Pick<
  DesktopStoreSnapshot,
  'canPickLocalFile' | 'canDock' | 'canPurifyWindow' | 'canSnapExternalWindow'
> {
  return {
    canPickLocalFile: Boolean(api && typeof api.pick_local_file === 'function'),
    canDock: Boolean(
      frameless &&
        api &&
        typeof api.enter_dock_mode === 'function' &&
        typeof api.exit_dock_mode === 'function',
    ),
    canPurifyWindow: Boolean(
      api &&
        typeof api.open_purify_window === 'function' &&
        typeof api.get_purify_window_state === 'function',
    ),
    canSnapExternalWindow: Boolean(
      frameless &&
        api &&
        typeof api.list_external_windows === 'function' &&
        typeof api.snap_external_window === 'function' &&
        typeof api.capture_external_window === 'function',
    ),
  };
}

function updateSnapshot(next: Partial<DesktopStoreSnapshot>): void {
  const merged: DesktopStoreSnapshot = {
    isFramelessDesktop: next.isFramelessDesktop ?? currentSnapshot.isFramelessDesktop,
    isMaximized: next.isMaximized ?? currentSnapshot.isMaximized,
    isDocked: next.isDocked ?? currentSnapshot.isDocked,
    dockSide: next.dockSide ?? currentSnapshot.dockSide,
    alwaysOnTop: next.alwaysOnTop ?? currentSnapshot.alwaysOnTop,
    canPickLocalFile: next.canPickLocalFile ?? currentSnapshot.canPickLocalFile,
    canDock: next.canDock ?? currentSnapshot.canDock,
    canPurifyWindow: next.canPurifyWindow ?? currentSnapshot.canPurifyWindow,
    canSnapExternalWindow: next.canSnapExternalWindow ?? currentSnapshot.canSnapExternalWindow,
  };
  if (
    merged.isFramelessDesktop === currentSnapshot.isFramelessDesktop &&
    merged.isMaximized === currentSnapshot.isMaximized &&
    merged.isDocked === currentSnapshot.isDocked &&
    merged.dockSide === currentSnapshot.dockSide &&
    merged.alwaysOnTop === currentSnapshot.alwaysOnTop &&
    merged.canPickLocalFile === currentSnapshot.canPickLocalFile &&
    merged.canDock === currentSnapshot.canDock &&
    merged.canPurifyWindow === currentSnapshot.canPurifyWindow &&
    merged.canSnapExternalWindow === currentSnapshot.canSnapExternalWindow
  ) {
    return;
  }
  currentSnapshot = merged;
  for (const listener of listeners) {
    listener();
  }
}

/**
 * 严格按后端返回的真实状态字典更新本地快照（绝不乐观假设成功）。
 */
function applyWindowStateFromResult(
  state: Partial<DesktopWindowState> | null | undefined,
  api: PyWebViewWindowApi | null,
): DesktopWindowState {
  if (!state || typeof state !== 'object') {
    const caps = readCapabilities(api, currentSnapshot.isFramelessDesktop);
    updateSnapshot(caps);
    return snapshotToWindowState(currentSnapshot);
  }

  const frameless =
    typeof state.frameless === 'boolean'
      ? state.frameless
      : currentSnapshot.isFramelessDesktop;
  const maximized =
    typeof state.maximized === 'boolean'
      ? frameless
        ? state.maximized
        : false
      : currentSnapshot.isMaximized;
  const docked =
    typeof state.docked === 'boolean'
      ? frameless
        ? state.docked
        : false
      : currentSnapshot.isDocked;
  const dockSide = normalizeDockSide(state.dock_side, currentSnapshot.dockSide);
  const alwaysOnTop =
    typeof state.always_on_top === 'boolean'
      ? frameless
        ? state.always_on_top
        : false
      : currentSnapshot.alwaysOnTop;

  updateSnapshot({
    isFramelessDesktop: frameless,
    isMaximized: maximized,
    isDocked: docked,
    dockSide,
    alwaysOnTop,
    ...readCapabilities(api, frameless),
  });
  return snapshotToWindowState(currentSnapshot);
}

function normalizePurifyState(raw: Partial<PurifyWindowState> | null | undefined): PurifyWindowState {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_PURIFY_STATE };
  }
  const open = Boolean(raw.open);
  const resourceIdRaw = raw.resource_id;
  const resourceId =
    typeof resourceIdRaw === 'number' && Number.isFinite(resourceIdRaw) ? resourceIdRaw : null;
  return {
    open,
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    purify_enabled: Boolean(raw.purify_enabled),
    resource_id: open ? resourceId : null,
  };
}

async function syncDesktopState(): Promise<DesktopWindowState> {
  const api = getPyWebViewApi();
  if (!api || typeof api.get_state !== 'function') {
    const caps = readCapabilities(api, false);
    updateSnapshot({
      isFramelessDesktop: false,
      isMaximized: false,
      isDocked: false,
      dockSide: 'right',
      alwaysOnTop: false,
      ...caps,
    });
    return snapshotToWindowState(currentSnapshot);
  }
  try {
    const state = await api.get_state();
    return applyWindowStateFromResult(state, api);
  } catch {
    const caps = readCapabilities(api, currentSnapshot.isFramelessDesktop);
    updateSnapshot(caps);
    return snapshotToWindowState(currentSnapshot);
  }
}

function ensureBridgeInitialized(): void {
  if (bridgeInitialized || typeof window === 'undefined') {
    return;
  }
  bridgeInitialized = true;

  const handleReady = () => {
    void syncDesktopState();
  };

  const handleExternalState = (event: Event) => {
    const detail = (event as CustomEvent<Partial<DesktopWindowState>>).detail;
    if (!detail || typeof detail !== 'object') return;
    applyWindowStateFromResult(detail, getPyWebViewApi());
  };

  const handleWindowResize = () => {
    if (!currentSnapshot.isFramelessDesktop) return;
    if (resizeSyncTimer !== null) {
      window.clearTimeout(resizeSyncTimer);
    }
    resizeSyncTimer = window.setTimeout(() => {
      resizeSyncTimer = null;
      void syncDesktopState();
    }, RESIZE_SYNC_DEBOUNCE_MS);
  };

  window.addEventListener('pywebviewready', handleReady);
  window.addEventListener('ai-study-window-state', handleExternalState);
  window.addEventListener('resize', handleWindowResize);

  // 若组件挂载时 pywebview 已经注入完成，则立即拉取一次初始状态
  if (getPyWebViewApi()) {
    void syncDesktopState();
  }
}

function subscribe(listener: () => void): () => void {
  ensureBridgeInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DesktopStoreSnapshot {
  return currentSnapshot;
}

/** 判断事件目标是否落在交互控件上，防止拖拽或双击最大化误吞按钮与输入点击。 */
export function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

/**
 * 为顶栏、品牌栏或贴边伴学条头部空白区域构造安全的拖拽（及可选双击最大化）处理器。
 *
 * 仅在 `isFramelessDesktop === true` 时生效：
 * - 单击拖拽移动超过 4px 时瞬时交由原生 Win32 `startDrag()` 接管；
 * - 未移动直接双击空白处且提供了 `toggleMaximize` 时稳定触发切换，绝不与原生拖拽抢占捕获。
 */
export function createDragRegionHandlers(options: {
  enabled: boolean;
  startDrag: () => Promise<boolean>;
  toggleMaximize?: () => Promise<boolean>;
}): {
  onMouseDown?: (event: ReactMouseEvent<HTMLElement>) => void;
  onDoubleClick?: (event: ReactMouseEvent<HTMLElement>) => void;
} {
  if (!options.enabled) {
    return {};
  }

  const onMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.detail >= 2) return;
    if (isInteractiveDragTarget(event.target)) return;

    const startX = event.screenX;
    const startY = event.screenY;

    const cleanup = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', cleanup);
      window.removeEventListener('blur', cleanup);
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.screenX - startX;
      const dy = moveEvent.screenY - startY;
      if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) {
        return;
      }
      cleanup();
      void options.startDrag();
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', cleanup);
    window.addEventListener('blur', cleanup);
  };

  if (!options.toggleMaximize) {
    return { onMouseDown };
  }

  const toggleMaximizeFn = options.toggleMaximize;
  const onDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (isInteractiveDragTarget(event.target)) return;
    void toggleMaximizeFn();
  };

  return { onMouseDown, onDoubleClick };
}

/**
 * 订阅无边框桌面窗口状态、贴边伴学与净化学习窗控制方法。
 * 在普通浏览器与 Edge `--app` 降级窗中安全返回 `isFramelessDesktop: false`。
 */
export function useDesktopWindow(): UseDesktopWindowResult {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const minimize = useCallback(async (): Promise<boolean> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.minimize !== 'function') return false;
    try {
      return Boolean(await api.minimize());
    } catch {
      return false;
    }
  }, []);

  const toggleMaximize = useCallback(async (): Promise<boolean> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.toggle_maximize !== 'function') return false;
    try {
      const wasDocked = currentSnapshot.isDocked;
      const result = await api.toggle_maximize();
      const nextMaximized = Boolean(result?.maximized);
      updateSnapshot({ isMaximized: nextMaximized });
      if (wasDocked) {
        void syncDesktopState();
      }
      return nextMaximized;
    } catch {
      return currentSnapshot.isMaximized;
    }
  }, []);

  const close = useCallback(async (): Promise<boolean> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.close !== 'function') return false;
    try {
      return Boolean(await api.close());
    } catch {
      return false;
    }
  }, []);

  const startDrag = useCallback(async (): Promise<boolean> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.start_drag !== 'function') return false;
    try {
      return Boolean(await api.start_drag());
    } catch {
      return false;
    }
  }, []);

  const startResize = useCallback(async (edge: WindowResizeEdge): Promise<boolean> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.start_resize !== 'function') return false;
    try {
      return Boolean(await api.start_resize(edge));
    } catch {
      return false;
    }
  }, []);

  const pickLocalFile = useCallback(
    async (kind: LocalFilePickKind = 'video'): Promise<string | null> => {
      const api = getPyWebViewApi();
      if (!api || typeof api.pick_local_file !== 'function') return null;
      try {
        const result = await api.pick_local_file(kind);
        const picked = typeof result?.path === 'string' ? result.path.trim() : '';
        return picked || null;
      } catch {
        return null;
      }
    },
    [],
  );

  const enterDockMode = useCallback(
    async (options: DockModeOptions = {}): Promise<DesktopWindowState> => {
      const api = getPyWebViewApi();
      if (!api || typeof api.enter_dock_mode !== 'function') {
        return snapshotToWindowState(currentSnapshot);
      }
      const width =
        typeof options.width === 'number' && Number.isFinite(options.width)
          ? Math.round(options.width)
          : DOCK_DEFAULT_WIDTH;
      const side: DockSide = options.side === 'left' ? 'left' : 'right';
      const alwaysOnTop = options.alwaysOnTop ?? true;

      try {
        const result = await api.enter_dock_mode(width, side, alwaysOnTop);
        return applyWindowStateFromResult(result, api);
      } catch {
        return snapshotToWindowState(currentSnapshot);
      }
    },
    [],
  );

  const exitDockMode = useCallback(async (): Promise<DesktopWindowState> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.exit_dock_mode !== 'function') {
      return snapshotToWindowState(currentSnapshot);
    }
    try {
      const result = await api.exit_dock_mode();
      return applyWindowStateFromResult(result, api);
    } catch {
      return snapshotToWindowState(currentSnapshot);
    }
  }, []);

  const setAlwaysOnTop = useCallback(
    async (enabled: boolean): Promise<DesktopWindowState> => {
      const api = getPyWebViewApi();
      if (!api || typeof api.set_always_on_top !== 'function') {
        return snapshotToWindowState(currentSnapshot);
      }
      try {
        const result = await api.set_always_on_top(Boolean(enabled));
        return applyWindowStateFromResult(result, api);
      } catch {
        return snapshotToWindowState(currentSnapshot);
      }
    },
    [],
  );

  const openPurifyWindow = useCallback(
    async (options: OpenPurifyWindowOptions): Promise<OpenPurifyWindowResult> => {
      const api = getPyWebViewApi();
      if (!api || typeof api.open_purify_window !== 'function') {
        return {
          ...EMPTY_PURIFY_STATE,
          ok: false,
          error: '当前处于普通浏览器环境，请通过桌面客户端启动以使用 WebView2 净化学习窗。',
        };
      }
      try {
        const raw = await api.open_purify_window(
          options.url,
          options.title ?? '',
          options.purifyCss ?? '',
          options.resourceId ?? null,
          Boolean(options.alignWithDock),
        );
        const normalized = normalizePurifyState(raw);
        if (options.alignWithDock) {
          await syncDesktopState();
        }
        return {
          ...normalized,
          ok: Boolean(raw?.ok),
          error: typeof raw?.error === 'string' ? raw.error : '',
        };
      } catch {
        return {
          ...EMPTY_PURIFY_STATE,
          ok: false,
          error: '打开净化学习窗失败，请稍后重试。',
        };
      }
    },
    [],
  );

  const applyPurifyCss = useCallback(async (css: string): Promise<ApplyPurifyCssResult> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.apply_purify_css !== 'function') {
      return { ok: false, open: false, purify_enabled: false };
    }
    try {
      const raw = await api.apply_purify_css(css);
      return {
        ok: Boolean(raw?.ok),
        open: Boolean(raw?.open),
        purify_enabled: Boolean(raw?.purify_enabled),
      };
    } catch {
      return { ok: false, open: false, purify_enabled: false };
    }
  }, []);

  const closePurifyWindow = useCallback(async (): Promise<ClosePurifyWindowResult> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.close_purify_window !== 'function') {
      return { ok: false, open: false };
    }
    try {
      const raw = await api.close_purify_window();
      return {
        ok: Boolean(raw?.ok),
        open: Boolean(raw?.open),
      };
    } catch {
      return { ok: false, open: false };
    }
  }, []);

  const getPurifyWindowState = useCallback(async (): Promise<PurifyWindowState> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.get_purify_window_state !== 'function') {
      return { ...EMPTY_PURIFY_STATE };
    }
    try {
      const raw = await api.get_purify_window_state();
      return normalizePurifyState(raw);
    } catch {
      return { ...EMPTY_PURIFY_STATE };
    }
  }, []);

  const listExternalWindows = useCallback(async (): Promise<ExternalWindowEntry[]> => {
    const api = getPyWebViewApi();
    if (!api || typeof api.list_external_windows !== 'function') {
      return [];
    }
    try {
      const rawList = await api.list_external_windows();
      if (!Array.isArray(rawList)) return [];
      const entries: ExternalWindowEntry[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const hwnd = typeof item.hwnd === 'number' && Number.isFinite(item.hwnd) ? Math.trunc(item.hwnd) : 0;
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (hwnd <= 0 || !title) continue;
        entries.push({
          hwnd,
          title,
          process_name: typeof item.process_name === 'string' ? item.process_name.trim() : '',
          pid: typeof item.pid === 'number' && Number.isFinite(item.pid) ? Math.trunc(item.pid) : 0,
        });
      }
      return entries;
    } catch {
      return [];
    }
  }, []);

  const snapExternalWindow = useCallback(
    async (
      hwnd: number,
      dockSide?: DockSide,
      dockWidth?: number,
    ): Promise<SnapExternalWindowResult> => {
      const targetHwnd = Number.isFinite(hwnd) ? Math.trunc(hwnd) : 0;
      const api = getPyWebViewApi();
      if (!api || typeof api.snap_external_window !== 'function') {
        return {
          ok: false,
          target_hwnd: targetHwnd,
          dock_state: snapshotToWindowState(currentSnapshot),
          error: '窗口并排与抓窗仅在桌面客户端可用',
        };
      }
      const side: DockSide = dockSide === 'left' ? 'left' : 'right';
      const width =
        typeof dockWidth === 'number' && Number.isFinite(dockWidth)
          ? Math.round(dockWidth)
          : DOCK_DEFAULT_WIDTH;
      try {
        const raw = await api.snap_external_window(targetHwnd, side, width);
        if (raw?.dock_state && typeof raw.dock_state === 'object') {
          applyWindowStateFromResult(raw.dock_state, api);
        }
        const ok = raw?.ok === true;
        return {
          ok,
          target_hwnd:
            typeof raw?.target_hwnd === 'number' && Number.isFinite(raw.target_hwnd)
              ? Math.trunc(raw.target_hwnd)
              : targetHwnd,
          dock_state: snapshotToWindowState(currentSnapshot),
          error: ok
            ? ''
            : typeof raw?.error === 'string' && raw.error.trim()
              ? raw.error.trim()
              : '自动并排外部软件失败，请手动拖动窗口至伴学条旁。',
        };
      } catch {
        return {
          ok: false,
          target_hwnd: targetHwnd,
          dock_state: snapshotToWindowState(currentSnapshot),
          error: '自动并排外部软件失败，请稍后重试。',
        };
      }
    },
    [],
  );

  const captureExternalWindow = useCallback(
    async (hwnd: number): Promise<CaptureExternalWindowResult> => {
      const targetHwnd = Number.isFinite(hwnd) ? Math.trunc(hwnd) : 0;
      const api = getPyWebViewApi();
      if (!api || typeof api.capture_external_window !== 'function') {
        return {
          ok: false,
          target_hwnd: targetHwnd,
          black_screen_blocked: false,
          data_url: '',
          width: 0,
          height: 0,
          size_kb: 0,
          error: '窗口并排与抓窗仅在桌面客户端可用',
        };
      }
      try {
        const raw = await api.capture_external_window(targetHwnd);
        const blackScreenBlocked = raw?.black_screen_blocked === true;
        const dataUrl = typeof raw?.data_url === 'string' ? raw.data_url : '';
        const ok = raw?.ok === true && !blackScreenBlocked && Boolean(dataUrl);
        return {
          ok,
          target_hwnd:
            typeof raw?.target_hwnd === 'number' && Number.isFinite(raw.target_hwnd)
              ? Math.trunc(raw.target_hwnd)
              : targetHwnd,
          black_screen_blocked: blackScreenBlocked,
          data_url: ok ? dataUrl : '',
          width: ok && typeof raw?.width === 'number' && Number.isFinite(raw.width) ? raw.width : 0,
          height:
            ok && typeof raw?.height === 'number' && Number.isFinite(raw.height) ? raw.height : 0,
          size_kb:
            ok && typeof raw?.size_kb === 'number' && Number.isFinite(raw.size_kb)
              ? raw.size_kb
              : 0,
          error: ok
            ? ''
            : typeof raw?.error === 'string' && raw.error.trim()
              ? raw.error.trim()
              : '抓取外部窗口画面失败，请确认窗口未最小化后重试。',
        };
      } catch {
        return {
          ok: false,
          target_hwnd: targetHwnd,
          black_screen_blocked: false,
          data_url: '',
          width: 0,
          height: 0,
          size_kb: 0,
          error: '抓取外部窗口画面失败，请稍后重试。',
        };
      }
    },
    [],
  );

  return {
    isFramelessDesktop: snapshot.isFramelessDesktop,
    isMaximized: snapshot.isMaximized,
    isDocked: snapshot.isDocked,
    dockSide: snapshot.dockSide,
    alwaysOnTop: snapshot.alwaysOnTop,
    canDock: snapshot.canDock,
    canPurifyWindow: snapshot.canPurifyWindow,
    canSnapExternalWindow: snapshot.canSnapExternalWindow,
    minimize,
    toggleMaximize,
    close,
    startDrag,
    startResize,
    canPickLocalFile: snapshot.canPickLocalFile,
    pickLocalFile,
    enterDockMode,
    exitDockMode,
    setAlwaysOnTop,
    openPurifyWindow,
    applyPurifyCss,
    closePurifyWindow,
    getPurifyWindowState,
    listExternalWindows,
    snapExternalWindow,
    captureExternalWindow,
  };
}
