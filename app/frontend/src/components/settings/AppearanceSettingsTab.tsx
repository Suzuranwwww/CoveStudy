/**
 * 设置中心「外观与皮肤」页签（AppearanceSettingsTab）。
 *
 * 完整支持以下交互并实时持久化落库：
 * 1. 3 套设计师预设主题可视微缩预览卡片一键秒切（通过局部 `data-theme` 直接复用 themes.css 令牌）；
 * 2. 主强调色快捷色盘、跟随主题默认及自定义 HEX 选色器（遵循后端 ACCENT_HEX_REGEX 校验）；
 * 3. 界面排版松紧度（舒展模式 / 紧凑模式）与界面字号（标准字号 / 大字舒适）实时切换；
 * 4. 软件全局背景壁纸（支持多图收藏切换、护眼显示强度与柔和虚化调节，铺满整个软件底层）；
 * 5. 首页学习大厅插画（自动四时段插画 / 自定义本地插画上传、预览与一键恢复默认）；
 * 6. 开源极客外挂皮肤 `data/custom.css`（`/api/theme/custom.css`）说明与热刷新按钮。
 */

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Check,
  Code2,
  Columns2,
  Compass,
  Image as ImageIcon,
  Layers,
  Loader2,
  Palette,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import {
  ImageCropModal,
  type ImageCropTarget,
} from '@/components/settings/ImageCropModal';
import {
  resolveEffectiveHour,
  resolveHeroTimePeriod,
} from '@/components/home/homeUtils';
import { useTour } from '@/components/tour/TourContext';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import {
  ACCENT_SWATCHES,
  DENSITY_OPTIONS,
  FONT_SCALE_OPTIONS,
  THEME_PRESETS,
  type ThemePresetMeta,
} from '@/styles/themePresets';
import {
  ACCENT_HEX_REGEX,
  APP_BG_BLUR_MAX,
  APP_BG_BLUR_MIN,
  APP_BG_GALLERY_MAX,
  APP_BG_OPACITY_MAX,
  APP_BG_OPACITY_MIN,
  type AppBgMode,
  type DensityName,
  type FontScaleName,
  type HeroBgMode,
  type ThemeName,
} from '@/types/api';

const ALLOWED_WALLPAPER_EXTS = ['.webp', '.png', '.jpg', '.jpeg'] as const;
const MAX_WALLPAPER_BYTES = 8 * 1024 * 1024; // 8MB（直接上传上限）
const MAX_CROP_SOURCE_BYTES = 25 * 1024 * 1024; // 25MB（进入裁剪器的原图上限，裁剪后自动压缩至 8MB 内）

/** 校验本地待裁剪/上传图片格式与基础体积，返回中文错误说明（合法返回 null）。 */
function validateImageForCrop(file: File): string | null {
  const lowerName = file.name.toLowerCase();
  const hasAllowedExt = ALLOWED_WALLPAPER_EXTS.some((ext) => lowerName.endsWith(ext));
  if (!hasAllowedExt) {
    return '图片格式不支持，请选择 .webp、.png、.jpg 或 .jpeg 格式的文件。';
  }
  if (file.size <= 0) {
    return '所选图片文件为空，请重新选择有效图片。';
  }
  if (file.size > MAX_CROP_SOURCE_BYTES) {
    return '原图体积超过 25MB 上限，请先压缩后再选择。';
  }
  return null;
}

/** 校验最终提交上传的文件体积（严格守住后端 8MB 限额）。 */
function validateUploadBytes(file: File): string | null {
  if (file.size <= 0) {
    return '图片文件为空，请重新选择有效图片。';
  }
  if (file.size > MAX_WALLPAPER_BYTES) {
    return '图片体积超过 8MB 上限，请裁剪或压缩后再上传。';
  }
  return null;
}

interface CropQueueSession {
  target: ImageCropTarget;
  files: File[];
  index: number;
  uploadedCount: number;
  skippedOverflow: number;
}

/** 主题微缩界面预览图：通过自身 `data-theme` 直接驱动 themes.css 变量，100% 所见即所得。 */
function ThemeMiniPreview({ preset }: { preset: ThemePresetMeta }) {
  return (
    <div
      data-theme={preset.id}
      aria-hidden="true"
      className="relative flex h-24 w-full overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderRadius: 'var(--radius-sm)',
        border: '1px solid var(--border-default)',
      }}
    >
      {/* 模拟微缩左侧栏 */}
      <div
        className="flex w-11 shrink-0 flex-col justify-between p-2"
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border-subtle)',
        }}
      >
        <div className="space-y-1.5">
          <div
            className="h-2.5 w-2.5 rounded-[3px]"
            style={{ backgroundColor: 'var(--accent)' }}
          />
          <div
            className="h-2 w-full rounded-[3px]"
            style={{ backgroundColor: 'var(--bg-active)' }}
          />
          <div
            className="h-1.5 w-5/6 rounded-[2px] opacity-60"
            style={{ backgroundColor: 'var(--border-strong)' }}
          />
        </div>
        <div className="flex items-center gap-1">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: 'var(--status-on)' }}
          />
          <span
            className="h-1.5 flex-1 rounded-[2px] opacity-55"
            style={{ backgroundColor: 'var(--border-strong)' }}
          />
        </div>
      </div>

      {/* 模拟微缩主内容区 */}
      <div className="flex flex-1 flex-col gap-2 p-2.5">
        <div className="flex items-center justify-between">
          <div
            className="h-2 w-12 rounded-[3px]"
            style={{ backgroundColor: 'var(--text-primary)', opacity: 0.78 }}
          />
          <div
            className="h-3.5 w-10 rounded-full"
            style={{ backgroundColor: 'var(--accent)' }}
          />
        </div>

        <div className="grid flex-1 grid-cols-3 gap-1.5">
          <div
            className="col-span-2 flex flex-col justify-between p-1.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-xs)',
            }}
          >
            <div
              className="h-1.5 w-3/4 rounded-[2px]"
              style={{ backgroundColor: 'var(--text-secondary)', opacity: 0.65 }}
            />
            <div
              className="h-1.5 w-1/2 rounded-[2px]"
              style={{ backgroundColor: 'var(--accent)', opacity: 0.75 }}
            />
          </div>
          <div
            className="flex flex-col justify-between p-1.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-xs)',
            }}
          >
            <div
              className="h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: 'var(--warm-wood)' }}
            />
            <div
              className="h-1.5 w-full rounded-[2px]"
              style={{ backgroundColor: 'var(--border-strong)', opacity: 0.6 }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppearanceSettingsTab() {
  const {
    theme,
    density,
    fontScale,
    accent,
    uiSettings,
    settingsSaving,
    updateUiSettings,
    refreshSettings,
    reloadCustomCss,
  } = useTheme();
  const { closeSettings, setActiveModuleId, showToast } = useApp();
  const { seenScenes, seenAutoCount, totalAutoCount, resetAllSeenTours, startTour } = useTour();

  const [hexInput, setHexInput] = useState<string>(accent);
  const [hexError, setHexError] = useState<string | null>(null);
  const [wallpaperBusy, setWallpaperBusy] = useState<boolean>(false);
  const [wallpaperError, setWallpaperError] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 软件全局背景壁纸状态（多图收藏、实时滑块与去抖持久化）
  const [appBgBusy, setAppBgBusy] = useState<boolean>(false);
  const [appBgError, setAppBgError] = useState<string | null>(null);
  const [draftOpacity, setDraftOpacity] = useState<number>(uiSettings.app_bg_opacity);
  const [draftBlur, setDraftBlur] = useState<number>(uiSettings.app_bg_blur);
  const appBgFileInputRef = useRef<HTMLInputElement | null>(null);
  const appBgSliderTimerRef = useRef<number | null>(null);

  // 交互式裁剪弹窗队列状态（同时服务于全局背景壁纸与首页大厅插画）
  const [cropSession, setCropSession] = useState<CropQueueSession | null>(null);
  const [cropSubmitting, setCropSubmitting] = useState<boolean>(false);

  const periodPreview = useMemo(
    () => resolveHeroTimePeriod(resolveEffectiveHour().hour),
    [],
  );

  useEffect(() => {
    setHexInput(accent);
    setHexError(null);
  }, [accent]);

  useEffect(() => {
    setPreviewFailed(false);
  }, [uiSettings.hero_bg_mode, uiSettings.hero_custom_bg]);

  useEffect(() => {
    setDraftOpacity(uiSettings.app_bg_opacity);
    setDraftBlur(uiSettings.app_bg_blur);
  }, [uiSettings.app_bg_opacity, uiSettings.app_bg_blur]);

  useEffect(() => {
    return () => {
      if (appBgSliderTimerRef.current !== null) {
        window.clearTimeout(appBgSliderTimerRef.current);
      }
    };
  }, []);

  const handleSelectTheme = async (nextTheme: ThemeName) => {
    if (nextTheme === theme) return;
    try {
      await updateUiSettings({ theme: nextTheme });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '主题切换保存失败，已恢复原设置'), 'error');
    }
  };

  const handleSelectDensity = async (nextDensity: DensityName) => {
    if (nextDensity === density) return;
    try {
      await updateUiSettings({ density: nextDensity });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '排版密度保存失败，已恢复原设置'), 'error');
    }
  };

  const handleSelectFontScale = async (nextScale: FontScaleName) => {
    if (nextScale === fontScale) return;
    try {
      await updateUiSettings({ font_scale: nextScale });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '界面字号保存失败，已恢复原设置'), 'error');
    }
  };

  const handleApplyAccent = async (nextAccent: string) => {
    const normalized = nextAccent.trim().toLowerCase();
    if (!ACCENT_HEX_REGEX.test(normalized)) {
      setHexError('请输入合法的 6 位 HEX 色值，例如 #2563eb');
      return;
    }
    setHexError(null);
    if (normalized === accent.toLowerCase()) return;
    try {
      await updateUiSettings({ accent: normalized });
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '强调色保存失败，已恢复原设置'), 'error');
    }
  };

  const handleCustomHexSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleApplyAccent(hexInput);
  };

  const hasCustomWallpaper = uiSettings.hero_custom_bg.trim().length > 0;
  const isCustomMode = uiSettings.hero_bg_mode === 'custom' && hasCustomWallpaper;
  const previewSrc = isCustomMode ? uiSettings.hero_custom_bg.trim() : periodPreview.image;

  const appBgGallery = uiSettings.app_bg_gallery;
  const activeAppBg = uiSettings.app_bg_image.trim();
  const isAppBgActive = uiSettings.app_bg_mode === 'custom' && activeAppBg.length > 0;

  const scheduleAppBgParamsSave = (nextOpacity: number, nextBlur: number) => {
    if (appBgSliderTimerRef.current !== null) {
      window.clearTimeout(appBgSliderTimerRef.current);
    }
    appBgSliderTimerRef.current = window.setTimeout(() => {
      appBgSliderTimerRef.current = null;
      void updateUiSettings({
        app_bg_opacity: nextOpacity,
        app_bg_blur: nextBlur,
      }).catch((error) => {
        showToast(getFriendlyErrorMessage(error, '背景参数保存失败，请稍后重试'), 'error');
      });
    }, 280);
  };

  const handleAppBgOpacityChange = (nextVal: number) => {
    setDraftOpacity(nextVal);
    document.documentElement.style.setProperty('--app-bg-opacity', String(nextVal / 100));
    scheduleAppBgParamsSave(nextVal, draftBlur);
  };

  const handleAppBgBlurChange = (nextVal: number) => {
    setDraftBlur(nextVal);
    document.documentElement.style.setProperty('--app-bg-blur', `${nextVal}px`);
    scheduleAppBgParamsSave(draftOpacity, nextVal);
  };

  const handleSelectAppBgMode = async (nextMode: AppBgMode) => {
    if (appBgBusy || settingsSaving) return;
    setAppBgError(null);

    if (nextMode === 'custom') {
      if (appBgGallery.length === 0 && !activeAppBg) {
        appBgFileInputRef.current?.click();
        return;
      }
      const targetUrl = activeAppBg || appBgGallery[0] || '';
      if (isAppBgActive && targetUrl === activeAppBg) return;
      try {
        await updateUiSettings({ app_bg_mode: 'custom', app_bg_image: targetUrl });
        showToast('已启用自定义全局背景壁纸', 'success');
      } catch (error) {
        const msg = getFriendlyErrorMessage(error, '全局背景切换失败，请稍后重试');
        setAppBgError(msg);
        showToast(msg, 'error');
      }
      return;
    }

    if (!isAppBgActive) return;
    try {
      await updateUiSettings({ app_bg_mode: 'none' });
      showToast('已切回纯净主题底色', 'success');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '全局背景关闭失败，请稍后重试');
      setAppBgError(msg);
      showToast(msg, 'error');
    }
  };

  const handleAppBgFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;

    const remainingSlots = APP_BG_GALLERY_MAX - appBgGallery.length;
    if (remainingSlots <= 0) {
      const msg = `全局壁纸库最多保存 ${APP_BG_GALLERY_MAX} 张图片，请先删除不再使用的图片后再上传。`;
      setAppBgError(msg);
      showToast(msg, 'error');
      return;
    }

    const batch = files.slice(0, remainingSlots);
    const skippedOverflow = files.length - batch.length;
    const validFiles: File[] = [];
    let firstError: string | null = null;

    for (const file of batch) {
      const errMsg = validateImageForCrop(file);
      if (errMsg) {
        if (!firstError) firstError = errMsg;
      } else {
        validFiles.push(file);
      }
    }

    if (validFiles.length === 0) {
      const msg = firstError || '未找到可上传的有效图片。';
      setAppBgError(msg);
      showToast(msg, 'error');
      return;
    }

    setAppBgError(firstError);
    setCropSession({
      target: 'app',
      files: validFiles,
      index: 0,
      uploadedCount: 0,
      skippedOverflow,
    });
  };

  const handleActivateAppBgItem = async (url: string) => {
    if (appBgBusy || settingsSaving) return;
    if (isAppBgActive && activeAppBg === url) return;
    setAppBgError(null);
    try {
      await updateUiSettings({ app_bg_mode: 'custom', app_bg_image: url });
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '切换全局壁纸失败，请稍后重试');
      setAppBgError(msg);
      showToast(msg, 'error');
    }
  };

  const handleDeleteAppBgItem = async (url: string) => {
    if (appBgBusy || settingsSaving) return;
    const filename = url.replace(/^\/uploads\//, '');
    if (!filename) return;
    setAppBgBusy(true);
    setAppBgError(null);
    try {
      await api.deleteAppWallpaper(filename);
      await refreshSettings();
      showToast('已移除该张全局壁纸', 'success');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '移除全局壁纸失败，请稍后重试');
      setAppBgError(msg);
      showToast(msg, 'error');
    } finally {
      setAppBgBusy(false);
    }
  };

  const handleClearAppWallpapers = async () => {
    if (appBgBusy || settingsSaving) return;
    setAppBgBusy(true);
    setAppBgError(null);
    try {
      await api.clearAppWallpapers();
      await refreshSettings();
      showToast('已清空全局壁纸库并恢复纯净主题底色', 'success');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '清空全局壁纸失败，请稍后重试');
      setAppBgError(msg);
      showToast(msg, 'error');
    } finally {
      setAppBgBusy(false);
    }
  };

  const handleSelectHeroBgMode = async (nextMode: HeroBgMode) => {
    if (wallpaperBusy || settingsSaving) return;
    setWallpaperError(null);

    if (nextMode === 'custom' && !hasCustomWallpaper) {
      fileInputRef.current?.click();
      return;
    }
    if (nextMode === uiSettings.hero_bg_mode) return;

    try {
      await updateUiSettings({ hero_bg_mode: nextMode });
      showToast(
        nextMode === 'custom'
          ? '已切换为首页自定义本地插画'
          : '已切换为自动随四时段变换默认插画',
        'success',
      );
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '插画模式切换失败，请稍后重试');
      setWallpaperError(msg);
      showToast(msg, 'error');
    }
  };

  const handleWallpaperFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // 清空 input 值，保证同一文件修改后可再次触发选择
    event.target.value = '';
    if (!file) return;

    const validationMsg = validateImageForCrop(file);
    if (validationMsg) {
      setWallpaperError(validationMsg);
      showToast(validationMsg, 'error');
      return;
    }

    setWallpaperError(null);
    setCropSession({
      target: 'hero',
      files: [file],
      index: 0,
      uploadedCount: 0,
      skippedOverflow: 0,
    });
  };

  /** 结束裁剪队列并根据已上传张数弹出温和汇总提示。 */
  const finishCropSession = async (session: CropQueueSession, finalUploaded: number) => {
    setCropSession(null);
    if (finalUploaded <= 0) return;
    await refreshSettings();
    if (session.target === 'hero') {
      showToast('首页学习大厅自定义插画已裁剪上传并立即生效', 'success');
      return;
    }
    const extraHint =
      session.skippedOverflow > 0
        ? `（壁纸库上限 ${APP_BG_GALLERY_MAX} 张，已跳过多余的 ${session.skippedOverflow} 张）`
        : '';
    showToast(
      finalUploaded > 1
        ? `已上传 ${finalUploaded} 张全局壁纸并立即生效${extraHint}`
        : `全局背景壁纸已上传并立即生效${extraHint}`,
      'success',
    );
  };

  /** 提交当前裁剪好或原图文件并推进至队列下一张。 */
  const handleCropFileSubmit = async (readyFile: File) => {
    if (!cropSession || cropSubmitting) return;
    const sizeErr = validateUploadBytes(readyFile);
    if (sizeErr) {
      if (cropSession.target === 'hero') setWallpaperError(sizeErr);
      else setAppBgError(sizeErr);
      showToast(sizeErr, 'error');
      return;
    }

    setCropSubmitting(true);
    try {
      if (cropSession.target === 'hero') {
        await api.uploadHeroWallpaper(readyFile);
      } else {
        await api.uploadAppWallpaper(readyFile);
      }
      const nextUploaded = cropSession.uploadedCount + 1;
      const nextIndex = cropSession.index + 1;
      if (nextIndex < cropSession.files.length) {
        setCropSession({
          ...cropSession,
          index: nextIndex,
          uploadedCount: nextUploaded,
        });
      } else {
        await finishCropSession(cropSession, nextUploaded);
      }
    } catch (error) {
      const fallback =
        cropSession.target === 'hero'
          ? '插画上传失败，请检查图片格式与大小后重试'
          : '壁纸上传失败，请检查图片格式与大小后重试';
      const msg = getFriendlyErrorMessage(error, fallback);
      if (cropSession.target === 'hero') setWallpaperError(msg);
      else setAppBgError(msg);
      showToast(msg, 'error');
    } finally {
      setCropSubmitting(false);
    }
  };

  const handleCropSkipCurrent = () => {
    if (!cropSession || cropSubmitting) return;
    const nextIndex = cropSession.index + 1;
    if (nextIndex < cropSession.files.length) {
      setCropSession({ ...cropSession, index: nextIndex });
    } else {
      void finishCropSession(cropSession, cropSession.uploadedCount);
    }
  };

  const handleCropCancel = () => {
    if (!cropSession || cropSubmitting) return;
    void finishCropSession(cropSession, cropSession.uploadedCount);
  };

  const handleResetWallpaper = async () => {
    if (wallpaperBusy || settingsSaving) return;
    setWallpaperBusy(true);
    setWallpaperError(null);
    try {
      await api.resetHeroWallpaper();
      await refreshSettings();
      showToast('已恢复默认四时段大厅插画', 'success');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '恢复默认插画失败，请稍后重试');
      setWallpaperError(msg);
      showToast(msg, 'error');
    } finally {
      setWallpaperBusy(false);
    }
  };

  const pickerValue = /^#[0-9a-fA-F]{6}$/.test(hexInput)
    ? hexInput
    : ACCENT_SWATCHES[0].hex;

  return (
    <div className="space-y-7">
      {/* 区块 1：3 套设计师预设皮肤 */}
      <section aria-labelledby="settings-theme-heading">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h3
              id="settings-theme-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Sparkles className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>主题预设</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              三套低视觉疲劳桌面配色，点击即可实时切换并自动保存。
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {THEME_PRESETS.map((preset) => {
            const selected = theme === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={settingsSaving}
                onClick={() => void handleSelectTheme(preset.id)}
                aria-pressed={selected}
                className="group flex cursor-pointer flex-col gap-2.5 p-2.5 text-left transition-all duration-150 disabled:cursor-wait"
                style={{
                  backgroundColor: selected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  borderRadius: 'var(--radius-md)',
                  boxShadow: selected ? 'var(--shadow-xs)' : 'none',
                }}
              >
                <ThemeMiniPreview preset={preset} />

                <div className="flex items-start justify-between gap-2 px-0.5">
                  <div className="min-w-0">
                    <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                      {preset.name}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[length:var(--font-size-xs)] leading-snug text-[var(--text-secondary)]">
                      {preset.subtitle}
                    </div>
                  </div>

                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors"
                    style={{
                      backgroundColor: selected ? 'var(--accent)' : 'transparent',
                      border: selected ? 'none' : '1px solid var(--border-default)',
                      color: 'var(--text-on-accent)',
                    }}
                  >
                    {selected && <Check className="h-3 w-3" strokeWidth={2.5} />}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* 区块 2：主强调色自定义 */}
      <section
        aria-labelledby="settings-accent-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3
              id="settings-accent-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Palette className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>主强调色</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              自定义导航高亮与主按钮强调色，自动适配浅色与深空模式的文字对比度。
            </p>
          </div>

          <button
            type="button"
            disabled={settingsSaving || accent === ''}
            onClick={() => void handleApplyAccent('')}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors disabled:cursor-default disabled:opacity-45"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <RotateCcw className="h-3 w-3" strokeWidth={2} />
            <span>跟随主题默认</span>
          </button>
        </div>

        {/* 快捷色盘 */}
        <div className="flex flex-wrap items-center gap-2.5">
          {ACCENT_SWATCHES.map((swatch) => {
            const isSelected = accent.toLowerCase() === swatch.hex.toLowerCase();
            return (
              <button
                key={swatch.hex}
                type="button"
                disabled={settingsSaving}
                onClick={() => void handleApplyAccent(swatch.hex)}
                title={`${swatch.name} (${swatch.hex})`}
                aria-label={`选择强调色 ${swatch.name}`}
                aria-pressed={isSelected}
                className="flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-2.5 py-1.5 transition-all duration-150"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: isSelected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)',
                }}
              >
                <span
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: swatch.hex,
                    border: '1px solid var(--border-default)',
                  }}
                >
                  {isSelected && (
                    <Check
                      className="h-2.5 w-2.5"
                      style={{ color: 'var(--text-on-accent)' }}
                      strokeWidth={3}
                    />
                  )}
                </span>
                <span className="text-[length:var(--font-size-xs)] font-medium">
                  {swatch.name}
                </span>
              </button>
            );
          })}
        </div>

        {/* 自定义取色器与 HEX 输入框 */}
        <form
          onSubmit={handleCustomHexSubmit}
          className="mt-3.5 flex flex-wrap items-center gap-2.5"
        >
          <label
            className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            <input
              type="color"
              aria-label="自定义取色器"
              value={pickerValue}
              onChange={(e) => {
                const next = e.target.value.toLowerCase();
                setHexInput(next);
                setHexError(null);
              }}
              onBlur={(e) => {
                void handleApplyAccent(e.target.value);
              }}
              className="h-5 w-6 cursor-pointer border-0 bg-transparent p-0"
            />
            <span className="text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              自定义取色
            </span>
          </label>

          <input
            type="text"
            value={hexInput}
            onChange={(e) => {
              setHexInput(e.target.value);
              if (hexError) setHexError(null);
            }}
            placeholder="#227ead（留空跟随预设）"
            maxLength={7}
            aria-label="自定义 HEX 色值"
            className="h-9 w-48 px-3 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] outline-none transition-colors"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: `1px solid ${hexError ? 'var(--status-bad)' : 'var(--border-default)'}`,
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-primary)',
            }}
          />

          <button
            type="submit"
            disabled={settingsSaving}
            className="h-9 shrink-0 cursor-pointer whitespace-nowrap px-3.5 text-[length:var(--font-size-xs)] font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            应用色值
          </button>
        </form>

        {hexError && (
          <p
            className="mt-1.5 mb-0 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--status-bad)' }}
          >
            {hexError}
          </p>
        )}
      </section>

      {/* 区块 3：排版松紧度 */}
      <section
        aria-labelledby="settings-density-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3">
          <h3
            id="settings-density-heading"
            className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
          >
            <Columns2 className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <span>排版松紧度</span>
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
            同步调整侧边栏宽度、顶栏高度、卡片内边距与基础字号。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {DENSITY_OPTIONS.map((option) => {
            const selected = density === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={settingsSaving}
                onClick={() => void handleSelectDensity(option.id)}
                aria-pressed={selected}
                className="flex cursor-pointer items-start justify-between gap-3 p-3.5 text-left transition-all duration-150"
                style={{
                  backgroundColor: selected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <div className="min-w-0">
                  <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                    {option.name}
                  </div>
                  <div className="mt-1 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                    {option.description}
                  </div>
                </div>
                <span
                  className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: selected ? 'var(--accent)' : 'transparent',
                    border: selected ? 'none' : '1px solid var(--border-default)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  {selected && <Check className="h-3 w-3" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 区块 3B：界面字号（两档全局字号：标准字号 / 大字舒适） */}
      <section
        aria-labelledby="settings-font-scale-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3">
          <h3
            id="settings-font-scale-heading"
            className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
          >
            <Type className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <span>界面字号</span>
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
            放大全站文字与控件高度，适合高分屏与长时间阅读；点击即可全局生效并自动保存。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {FONT_SCALE_OPTIONS.map((option) => {
            const selected = fontScale === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={settingsSaving}
                onClick={() => void handleSelectFontScale(option.id)}
                aria-pressed={selected}
                className="flex cursor-pointer items-start justify-between gap-3 p-3.5 text-left transition-all duration-150 disabled:cursor-wait"
                style={{
                  backgroundColor: selected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <div className="min-w-0">
                  <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                    {option.name}
                  </div>
                  <div className="mt-1 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                    {option.description}
                  </div>
                </div>
                <span
                  className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: selected ? 'var(--accent)' : 'transparent',
                    border: selected ? 'none' : '1px solid var(--border-default)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  {selected && <Check className="h-3 w-3" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 区块 4：软件全局背景壁纸（整套软件窗口的自定义底层壁纸与多图收藏库） */}
      <section
        aria-labelledby="settings-app-bg-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3">
          <h3
            id="settings-app-bg-heading"
            className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
          >
            <Layers className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <span>软件全局背景壁纸</span>
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
            为整个软件界面铺设自定义背景图片，自动叠合主题护眼磨砂层次，支持多图收藏随时切换。
          </p>
        </div>

        {/* 全局背景开关双卡 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(
            [
              {
                id: 'none' as AppBgMode,
                title: '纯净主题底色（默认）',
                desc: '保持清爽零干扰的纯色手账纸感或深空底色，不加载全局背景图。',
              },
              {
                id: 'custom' as AppBgMode,
                title: '自定义全局背景壁纸',
                desc: '上传本地图片铺满整个软件窗口底层，支持多张收藏与柔和度调节。',
              },
            ] as const
          ).map((modeOption) => {
            const selected = modeOption.id === 'custom' ? isAppBgActive : !isAppBgActive;
            return (
              <button
                key={modeOption.id}
                type="button"
                disabled={appBgBusy || settingsSaving}
                onClick={() => void handleSelectAppBgMode(modeOption.id)}
                aria-pressed={selected}
                className="flex cursor-pointer items-start justify-between gap-3 p-3.5 text-left transition-all duration-150 disabled:cursor-wait disabled:opacity-60"
                style={{
                  backgroundColor: selected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <div className="min-w-0">
                  <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                    {modeOption.title}
                  </div>
                  <div className="mt-1 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                    {modeOption.desc}
                  </div>
                </div>
                <span
                  className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: selected ? 'var(--accent)' : 'transparent',
                    border: selected ? 'none' : '1px solid var(--border-default)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  {selected && <Check className="h-3 w-3" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>

        {/* 个人全局壁纸库与护眼参数调节 */}
        <div
          className="mt-3 space-y-3.5 p-3.5"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={appBgFileInputRef}
                type="file"
                multiple
                accept=".webp,.png,.jpg,.jpeg,image/webp,image/png,image/jpeg"
                onChange={(e) => void handleAppBgFileChange(e)}
                className="hidden"
                aria-label="选择软件全局背景壁纸图片"
              />

              <button
                type="button"
                disabled={appBgBusy || settingsSaving || appBgGallery.length >= APP_BG_GALLERY_MAX}
                onClick={() => appBgFileInputRef.current?.click()}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                {appBgBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Upload className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                <span>{appBgBusy ? '正在上传…' : '上传全局壁纸'}</span>
              </button>

              {appBgGallery.length > 0 && (
                <button
                  type="button"
                  disabled={appBgBusy || settingsSaving}
                  onClick={() => void handleClearAppWallpapers()}
                  className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-45"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>清空全部壁纸</span>
                </button>
              )}
            </div>

            <span className="shrink-0 whitespace-nowrap font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] text-[var(--text-muted)]">
              壁纸库 {appBgGallery.length} / {APP_BG_GALLERY_MAX} 张 · 单张 ≤ 8MB
            </span>
          </div>

          {appBgGallery.length === 0 ? (
            <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              支持一次选择多张 .webp / .png / .jpg / .jpeg 图片，上传前可在裁剪窗口自由拖动选区与缩放（完美适配竖版图），点选缩略图即可秒切全站背景。
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {appBgGallery.map((url, idx) => {
                const selected = isAppBgActive && activeAppBg === url;
                return (
                  <div
                    key={url}
                    className="group relative h-20 overflow-hidden transition-all duration-150"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      border: `2px solid ${selected ? 'var(--accent)' : 'var(--border-default)'}`,
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: selected ? 'var(--shadow-xs)' : 'none',
                    }}
                  >
                    <button
                      type="button"
                      disabled={appBgBusy || settingsSaving}
                      onClick={() => void handleActivateAppBgItem(url)}
                      aria-label={`切换到全局壁纸 ${idx + 1}`}
                      aria-pressed={selected}
                      className="block h-full w-full cursor-pointer border-0 bg-transparent p-0"
                    >
                      <img
                        src={url}
                        alt={`全局壁纸 ${idx + 1}`}
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                    </button>

                    {selected && (
                      <span
                        className="pointer-events-none absolute bottom-1.5 left-1.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          backgroundColor: 'var(--accent)',
                          color: 'var(--text-on-accent)',
                        }}
                      >
                        <Check className="h-2.5 w-2.5" strokeWidth={2.8} />
                        <span>使用中</span>
                      </span>
                    )}

                    <button
                      type="button"
                      disabled={appBgBusy || settingsSaving}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteAppBgItem(url);
                      }}
                      title="从壁纸库移除此图片"
                      aria-label={`删除全局壁纸 ${idx + 1}`}
                      className="absolute top-1.5 right-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full opacity-85 transition-opacity hover:opacity-100"
                      style={{
                        backgroundColor: 'var(--bg-overlay)',
                        color: 'var(--text-on-accent)',
                        border: 'none',
                      }}
                    >
                      <X className="h-3 w-3" strokeWidth={2.4} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* 护眼参数双滑块（仅当壁纸库非空时展示，拖动 60fps 实时预览） */}
          {appBgGallery.length > 0 && (
            <div
              className="grid grid-cols-1 gap-3 pt-3 sm:grid-cols-2"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              <label className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2 text-[length:var(--font-size-xs)]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                    <span>壁纸显色强度</span>
                  </span>
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {draftOpacity}%
                  </span>
                </div>
                <input
                  type="range"
                  min={APP_BG_OPACITY_MIN}
                  max={APP_BG_OPACITY_MAX}
                  step={2}
                  disabled={!isAppBgActive}
                  value={draftOpacity}
                  onChange={(e) => handleAppBgOpacityChange(Number(e.target.value))}
                  aria-label="壁纸显色强度"
                  className="w-full cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-45"
                />
                <span className="text-[11px] text-[var(--text-muted)]">
                  数值越低越护眼柔和，越高画面越鲜明（默认 26%）
                </span>
              </label>

              <label className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2 text-[length:var(--font-size-xs)]">
                  <span className="font-medium text-[var(--text-primary)]">背景轻柔虚化</span>
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                    {draftBlur}px
                  </span>
                </div>
                <input
                  type="range"
                  min={APP_BG_BLUR_MIN}
                  max={APP_BG_BLUR_MAX}
                  step={1}
                  disabled={!isAppBgActive}
                  value={draftBlur}
                  onChange={(e) => handleAppBgBlurChange(Number(e.target.value))}
                  aria-label="背景轻柔虚化"
                  className="w-full cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-45"
                />
                <span className="text-[11px] text-[var(--text-muted)]">
                  适度虚化让卡片与文字更清晰（0px 为原图清晰呈现）
                </span>
              </label>
            </div>
          )}
        </div>

        {appBgError && (
          <p
            role="alert"
            className="mt-2 mb-0 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--status-bad)' }}
          >
            {appBgError}
          </p>
        )}
      </section>

      {/* 区块 5：首页学习大厅插画（仅作用于首页顶部横幅，与上方软件全局背景壁纸清晰区分） */}
      <section
        aria-labelledby="settings-wallpaper-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3">
          <h3
            id="settings-wallpaper-heading"
            className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
          >
            <ImageIcon className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <span>首页学习大厅插画</span>
          </h3>
          <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
            仅作用于首页顶部学习大厅横幅；默认随晨光、午后、暮色与深夜自动变换，也可上传本地插画替换。
          </p>
        </div>

        {/* 插画模式切换双卡 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(
            [
              {
                id: 'auto-time' as HeroBgMode,
                title: '自动随四时段变换默认插画',
                desc: '按本机时间在晨、午、暮、夜四幅高雅插画间自动流转。',
              },
              {
                id: 'custom' as HeroBgMode,
                title: '自定义本地插画',
                desc: '上传本地 WebP / PNG / JPG 横幅插画（上限 8MB），首页大厅即时生效。',
              },
            ] as const
          ).map((modeOption) => {
            const selected =
              modeOption.id === 'custom' ? isCustomMode : !isCustomMode;
            return (
              <button
                key={modeOption.id}
                type="button"
                disabled={wallpaperBusy || settingsSaving}
                onClick={() => void handleSelectHeroBgMode(modeOption.id)}
                aria-pressed={selected}
                className="flex cursor-pointer items-start justify-between gap-3 p-3.5 text-left transition-all duration-150 disabled:cursor-wait disabled:opacity-60"
                style={{
                  backgroundColor: selected
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-subtle)'}`,
                  borderRadius: 'var(--radius-md)',
                }}
              >
                <div className="min-w-0">
                  <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                    {modeOption.title}
                  </div>
                  <div className="mt-1 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                    {modeOption.desc}
                  </div>
                </div>
                <span
                  className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: selected ? 'var(--accent)' : 'transparent',
                    border: selected ? 'none' : '1px solid var(--border-default)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  {selected && <Check className="h-3 w-3" strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>

        {/* 微缩插画预览与上传 / 恢复操作区 */}
        <div
          className="mt-3 flex flex-col gap-3.5 p-3.5 sm:flex-row sm:items-center"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div
            className="relative h-24 w-full shrink-0 overflow-hidden sm:w-48"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            {!previewFailed ? (
              <img
                src={previewSrc}
                alt={isCustomMode ? '当前自定义大厅插画预览' : '当前四时段默认插画预览'}
                onError={() => setPreviewFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[length:var(--font-size-xs)] text-[var(--text-muted)]">
                <ImageIcon className="h-5 w-5" strokeWidth={1.8} />
                <span>预览加载失败</span>
              </div>
            )}

            <span
              className="absolute top-1.5 left-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: 'var(--glass-bg)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)',
                backdropFilter: 'blur(8px)',
                WebkitBackdropFilter: 'blur(8px)',
              }}
            >
              {isCustomMode ? '自定义插画' : `自动 · ${periodPreview.periodLabel}`}
            </span>
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-between gap-2.5">
            <div>
              <div className="text-[length:var(--font-size-xs)] font-semibold text-[var(--text-primary)]">
                {isCustomMode
                  ? '正在使用首页自定义本地插画'
                  : hasCustomWallpaper
                    ? '已暂停自定义插画（保留上次上传）'
                    : `当前展示：${periodPreview.periodLabel}默认插画`}
              </div>
              <p className="mt-0.5 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                推荐宽幅横图（如 1600×520 以上），仅支持 .webp / .png / .jpg / .jpeg，单张不超过 8MB。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".webp,.png,.jpg,.jpeg,image/webp,image/png,image/jpeg"
                onChange={(e) => void handleWallpaperFileChange(e)}
                className="hidden"
                aria-label="选择首页学习大厅本地插画图片"
              />

              <button
                type="button"
                disabled={wallpaperBusy || settingsSaving}
                onClick={() => fileInputRef.current?.click()}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-55"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                {wallpaperBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Upload className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                <span>
                  {wallpaperBusy
                    ? '正在处理…'
                    : hasCustomWallpaper
                      ? '更换本地插画'
                      : '上传本地插画'}
                </span>
              </button>

              <button
                type="button"
                disabled={wallpaperBusy || settingsSaving || (!isCustomMode && !hasCustomWallpaper)}
                onClick={() => void handleResetWallpaper()}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-45"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-secondary)',
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
                <span>恢复默认四时段插画</span>
              </button>
            </div>
          </div>
        </div>

        {wallpaperError && (
          <p
            role="alert"
            className="mt-2 mb-0 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--status-bad)' }}
          >
            {wallpaperError}
          </p>
        )}
      </section>

      {/* 区块 5：开源极客外挂皮肤提示 */}
      <section
        className="flex flex-wrap items-center justify-between gap-3 p-3.5"
        style={{
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px dashed var(--border-default)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <Code2
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
            strokeWidth={2}
          />
          <div className="min-w-0">
            <div className="text-[length:var(--font-size-xs)] font-semibold text-[var(--text-primary)]">
              支持外挂自定义样式表（custom.css）
            </div>
            <p className="mt-0.5 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              可在本地数据目录创建{' '}
              <code className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                data/custom.css
              </code>{' '}
              覆写任意 CSS 设计令牌变量，应用已自动挂载{' '}
              <code className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                /api/theme/custom.css
              </code>
              。
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            reloadCustomCss();
            showToast('已重新加载外挂自定义样式表', 'success');
          }}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-sm)',
            color: 'var(--text-primary)',
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
          <span>刷新外挂样式</span>
        </button>
      </section>

      {/* 区块 6：新手交互引导（纯本地状态，支持一键重置或重播首页引导） */}
      <section
        aria-labelledby="settings-tour-heading"
        className="flex flex-wrap items-center justify-between gap-3 p-3.5"
        style={{
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <Compass
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
            strokeWidth={2}
          />
          <div className="min-w-0">
            <div
              id="settings-tour-heading"
              className="text-[length:var(--font-size-xs)] font-semibold text-[var(--text-primary)]"
            >
              新手交互引导
            </div>
            <p className="mt-0.5 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              已完成{' '}
              <strong className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                {seenAutoCount} / {totalAutoCount}
              </strong>{' '}
              个页面的首次引导 · 也可随时点界面右上角「?」重播当前页指引。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={seenAutoCount === 0 && Object.keys(seenScenes).length === 0}
            onClick={() => {
              resetAllSeenTours();
              showToast('已重置新手自动引导，后续进入各页面将重新触发一次轻引导', 'success');
            }}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-45"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
            <span>重置首次自动引导</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const inDock = Boolean(document.querySelector('.dock-shell'));
              closeSettings();
              if (inDock) {
                startTour('dock');
                showToast('当前处于贴边模式，已为你重播贴边伴学引导', 'info');
              } else {
                setActiveModuleId('home');
                startTour('home');
              }
            }}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            <Play className="h-3.5 w-3.5 shrink-0 fill-current" strokeWidth={2} />
            <span>立即重播首页引导</span>
          </button>
        </div>
      </section>

      {/* 交互式图片裁剪弹窗（服务于全局背景壁纸与首页大厅插画，支持竖图选区与多图队列） */}
      <ImageCropModal
        open={cropSession !== null}
        target={cropSession?.target ?? 'app'}
        file={cropSession ? cropSession.files[cropSession.index] ?? null : null}
        queueIndex={cropSession ? cropSession.index + 1 : 1}
        queueTotal={cropSession ? cropSession.files.length : 1}
        submitting={cropSubmitting}
        onConfirm={handleCropFileSubmit}
        onUseOriginal={handleCropFileSubmit}
        onSkip={handleCropSkipCurrent}
        onCancel={handleCropCancel}
      />
    </div>
  );
}
