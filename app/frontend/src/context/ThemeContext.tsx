/**
 * 皮肤主题与系统设置上下文（ThemeContext）。
 *
 * 职责：
 * 1. 驱动 `<html data-theme="..." data-density="...">` 及动态 `ui.accent` CSS 变量覆写；
 * 2. 自动在 `<head>` 末尾挂载 `<link id="ai-study-custom-css" rel="stylesheet" href="/api/theme/custom.css" />`，
 *    保障开源极客用户外挂皮肤具备最高覆盖优先级；
 * 3. 启动时调用 `GET /api/settings` 同步已持久化偏好；修改时立即本地生效并调用 `PUT /api/settings` 落库，
 *    如落库失败则平滑回滚并抛出友好中文错误；
 * 4. 向 `T1.3` / `T1.4` / `T1.5` 暴露完整 `settings` 与局部更新方法，避免重复请求。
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
import { api } from '@/api/client';
import { applyAccentTokens } from '@/styles/themePresets';
import {
  APP_BG_BLUR_DEFAULT,
  APP_BG_BLUR_MAX,
  APP_BG_BLUR_MIN,
  APP_BG_OPACITY_DEFAULT,
  APP_BG_OPACITY_MAX,
  APP_BG_OPACITY_MIN,
  type DensityName,
  type FontScaleName,
  type SettingsOut,
  type SettingsUpdateIn,
  type ThemeName,
  type UiSettingsOut,
  type UiSettingsUpdate,
} from '@/types/api';

const CUSTOM_CSS_LINK_ID = 'ai-study-custom-css';
const CUSTOM_CSS_HREF = '/api/theme/custom.css';
const LOCAL_CACHE_KEY = 'study_companion_ui_cache_v1';

const DEFAULT_UI_SETTINGS: UiSettingsOut = {
  theme: 'warm-paper',
  accent: '',
  density: 'comfortable',
  font_scale: 'standard',
  hero_bg_mode: 'auto-time',
  hero_custom_bg: '',
  app_bg_mode: 'none',
  app_bg_image: '',
  app_bg_gallery: [],
  app_bg_opacity: APP_BG_OPACITY_DEFAULT,
  app_bg_blur: APP_BG_BLUR_DEFAULT,
};

const VALID_THEMES = new Set<ThemeName>(['warm-paper', 'minimal-crisp', 'quiet-dark']);
const VALID_DENSITIES = new Set<DensityName>(['comfortable', 'compact']);
const VALID_FONT_SCALES = new Set<FontScaleName>(['standard', 'large']);

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeUiSettings(raw: Partial<UiSettingsOut> | null | undefined): UiSettingsOut {
  if (!raw || typeof raw !== 'object') return DEFAULT_UI_SETTINGS;
  const gallery = Array.isArray(raw.app_bg_gallery)
    ? raw.app_bg_gallery.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : [];
  const activeBg = typeof raw.app_bg_image === 'string' ? raw.app_bg_image.trim() : '';
  const appBgMode = raw.app_bg_mode === 'custom' && activeBg.length > 0 ? 'custom' : 'none';
  return {
    theme: raw.theme && VALID_THEMES.has(raw.theme) ? raw.theme : DEFAULT_UI_SETTINGS.theme,
    accent: typeof raw.accent === 'string' ? raw.accent : '',
    density:
      raw.density && VALID_DENSITIES.has(raw.density)
        ? raw.density
        : DEFAULT_UI_SETTINGS.density,
    font_scale:
      raw.font_scale && VALID_FONT_SCALES.has(raw.font_scale)
        ? raw.font_scale
        : DEFAULT_UI_SETTINGS.font_scale,
    hero_bg_mode: raw.hero_bg_mode === 'custom' ? 'custom' : 'auto-time',
    hero_custom_bg: typeof raw.hero_custom_bg === 'string' ? raw.hero_custom_bg : '',
    app_bg_mode: appBgMode,
    app_bg_image: activeBg,
    app_bg_gallery: gallery,
    app_bg_opacity: clampInt(
      raw.app_bg_opacity,
      APP_BG_OPACITY_DEFAULT,
      APP_BG_OPACITY_MIN,
      APP_BG_OPACITY_MAX,
    ),
    app_bg_blur: clampInt(
      raw.app_bg_blur,
      APP_BG_BLUR_DEFAULT,
      APP_BG_BLUR_MIN,
      APP_BG_BLUR_MAX,
    ),
  };
}

/** 读取本地首屏缓存，减少启动瞬间主题闪烁（以服务端 GET /api/settings 为最终真源）。 */
function loadCachedUiSettings(): UiSettingsOut {
  try {
    const raw = window.localStorage.getItem(LOCAL_CACHE_KEY);
    if (!raw) return DEFAULT_UI_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<UiSettingsOut>;
    return normalizeUiSettings(parsed);
  } catch {
    return DEFAULT_UI_SETTINGS;
  }
}

function saveCachedUiSettings(ui: UiSettingsOut): void {
  try {
    window.localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(ui));
  } catch {
    // 无痕或受限环境下忽略本地缓存写入错误
  }
}

/** 将主题、密度、字号、全局背景参数与强调色同步到文档根节点。 */
function applyUiToDocument(ui: UiSettingsOut): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', ui.theme);
  root.setAttribute('data-density', ui.density);
  root.setAttribute('data-font-scale', ui.font_scale);
  if (ui.app_bg_mode === 'custom' && ui.app_bg_image.trim().length > 0) {
    root.setAttribute('data-app-bg', 'active');
  } else {
    root.removeAttribute('data-app-bg');
  }
  root.style.setProperty('--app-bg-opacity', String(ui.app_bg_opacity / 100));
  root.style.setProperty('--app-bg-blur', `${ui.app_bg_blur}px`);
  applyAccentTokens(root, ui.accent, ui.theme);
}

/** 确保 `<link id="ai-study-custom-css" />` 始终挂载在 `<head>` 末尾。 */
function mountCustomCssLink(cacheBust = false): void {
  const existing = document.getElementById(CUSTOM_CSS_LINK_ID) as HTMLLinkElement | null;
  const href = cacheBust ? `${CUSTOM_CSS_HREF}?t=${Date.now()}` : CUSTOM_CSS_HREF;

  if (existing) {
    if (cacheBust || existing.getAttribute('href') !== href) {
      existing.setAttribute('href', href);
    }
    if (document.head.lastElementChild !== existing) {
      document.head.appendChild(existing);
    }
    return;
  }

  const link = document.createElement('link');
  link.id = CUSTOM_CSS_LINK_ID;
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}

export interface ThemeContextValue {
  theme: ThemeName;
  density: DensityName;
  fontScale: FontScaleName;
  accent: string;
  uiSettings: UiSettingsOut;
  /** 后端返回的完整设置对象（供 T1.5a 复用 focus / llm 区块）。 */
  settings: SettingsOut | null;
  settingsLoading: boolean;
  settingsSaving: boolean;
  /** 立即应用并持久化外观偏好（局部字段更新）。 */
  updateUiSettings: (patch: UiSettingsUpdate) => Promise<SettingsOut>;
  /** 局部或整体更新任意设置区块（ui / focus / llm）并落库。 */
  updateSettings: (patch: SettingsUpdateIn) => Promise<SettingsOut>;
  /** 重新从后端拉取系统设置。 */
  refreshSettings: () => Promise<SettingsOut | null>;
  /** 强制重新加载 `/api/theme/custom.css` 外挂样式。 */
  reloadCustomCss: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [uiSettings, setUiSettings] = useState<UiSettingsOut>(() => {
    const initial = loadCachedUiSettings();
    applyUiToDocument(initial);
    return initial;
  });
  const [settings, setSettings] = useState<SettingsOut | null>(null);
  const [settingsLoading, setSettingsLoading] = useState<boolean>(true);
  const [settingsSaving, setSettingsSaving] = useState<boolean>(false);

  const uiSettingsRef = useRef<UiSettingsOut>(uiSettings);
  uiSettingsRef.current = uiSettings;

  // 每次外观状态变更同步 DOM 属性与本地缓存
  useEffect(() => {
    applyUiToDocument(uiSettings);
    saveCachedUiSettings(uiSettings);
  }, [uiSettings]);

  // 启动时挂载 custom.css 并在首次加载时向后端同步持久化设置
  const refreshSettings = useCallback(async (): Promise<SettingsOut | null> => {
    setSettingsLoading(true);
    try {
      const remote = await api.getSettings();
      const normalizedUi = normalizeUiSettings(remote.ui);
      const normalizedRemote: SettingsOut = { ...remote, ui: normalizedUi };
      setSettings(normalizedRemote);
      setUiSettings(normalizedUi);
      return normalizedRemote;
    } catch {
      // 离线或后端未启动时静默保持当前外观，不阻塞界面渲染
      return null;
    } finally {
      setSettingsLoading(false);
    }
  }, []);

  useEffect(() => {
    mountCustomCssLink(false);
    void refreshSettings();
  }, [refreshSettings]);

  const updateSettings = useCallback(async (patch: SettingsUpdateIn): Promise<SettingsOut> => {
    const prevUi = uiSettingsRef.current;

    // 外观字段乐观更新，带来商业级零延迟切换手感
    if (patch.ui) {
      const nextAppImage =
        patch.ui.app_bg_image !== undefined && patch.ui.app_bg_image !== null
          ? patch.ui.app_bg_image
          : prevUi.app_bg_image;
      const nextAppMode =
        patch.ui.app_bg_mode !== undefined && patch.ui.app_bg_mode !== null
          ? patch.ui.app_bg_mode
          : prevUi.app_bg_mode;
      const nextUi: UiSettingsOut = {
        theme: patch.ui.theme ?? prevUi.theme,
        accent: patch.ui.accent !== undefined && patch.ui.accent !== null ? patch.ui.accent : prevUi.accent,
        density: patch.ui.density ?? prevUi.density,
        font_scale: patch.ui.font_scale ?? prevUi.font_scale,
        hero_bg_mode: patch.ui.hero_bg_mode ?? prevUi.hero_bg_mode,
        hero_custom_bg:
          patch.ui.hero_custom_bg !== undefined && patch.ui.hero_custom_bg !== null
            ? patch.ui.hero_custom_bg
            : prevUi.hero_custom_bg,
        app_bg_mode: nextAppMode === 'custom' && nextAppImage.trim().length > 0 ? 'custom' : 'none',
        app_bg_image: nextAppImage,
        app_bg_gallery: prevUi.app_bg_gallery,
        app_bg_opacity:
          patch.ui.app_bg_opacity !== undefined && patch.ui.app_bg_opacity !== null
            ? patch.ui.app_bg_opacity
            : prevUi.app_bg_opacity,
        app_bg_blur:
          patch.ui.app_bg_blur !== undefined && patch.ui.app_bg_blur !== null
            ? patch.ui.app_bg_blur
            : prevUi.app_bg_blur,
      };
      setUiSettings(nextUi);
    }

    setSettingsSaving(true);
    try {
      const saved = await api.updateSettings(patch);
      const normalizedUi = normalizeUiSettings(saved.ui);
      const normalizedSaved: SettingsOut = { ...saved, ui: normalizedUi };
      setSettings(normalizedSaved);
      setUiSettings(normalizedUi);
      return normalizedSaved;
    } catch (error) {
      // 落库失败时回滚乐观 UI，确保展示与后端真实状态一致
      if (patch.ui) {
        setUiSettings(prevUi);
      }
      throw error;
    } finally {
      setSettingsSaving(false);
    }
  }, []);

  const updateUiSettings = useCallback(
    (patch: UiSettingsUpdate): Promise<SettingsOut> => updateSettings({ ui: patch }),
    [updateSettings],
  );

  const reloadCustomCss = useCallback(() => {
    mountCustomCssLink(true);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme: uiSettings.theme,
      density: uiSettings.density,
      fontScale: uiSettings.font_scale,
      accent: uiSettings.accent,
      uiSettings,
      settings,
      settingsLoading,
      settingsSaving,
      updateUiSettings,
      updateSettings,
      refreshSettings,
      reloadCustomCss,
    }),
    [
      uiSettings,
      settings,
      settingsLoading,
      settingsSaving,
      updateUiSettings,
      updateSettings,
      refreshSettings,
      reloadCustomCss,
    ],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** 读取与控制应用主题、密度、主强调色及系统设置的 Hook。 */
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme 必须在 ThemeProvider 内部使用');
  }
  return ctx;
}
