/**
 * 四时段主视觉学习大厅组件（HeroLobby）。
 *
 * 职责：
 * 1. 自动按本机小时（支持 `?_hour=2/8/15/19` 调试走查）切换晨/午/暮/夜 4 张宽幅插画；
 * 2. 兼容用户在设置中配置的自定义壁纸（`uiSettings.hero_bg_mode === 'custom'`），加载失败自动无缝降级回四时段插画；
 * 3. 严守构图视觉守卫：`minHeight`（316px/260px）、`object-right-bottom` 锚定右下角，
 *    全部文字、按钮与数据微芯片严格收敛在左侧 60% 留白区，右侧 35% 电脑书桌与窗景完全零遮挡；
 * 4. 无活跃专注且存在 `resume_hint` 时，左侧主按钮智能升级为「一键续学 · <任务名>」零摩擦直启；
 *    底部真实展示 `next_milestone` 可点击目标芯片，点击直达「目标与计划」模块。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  Flame,
  Hourglass,
  MoonStar,
  Play,
  RefreshCw,
  Sun,
  Sunrise,
  Sunset,
  Target,
  Timer,
  WifiOff,
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import { applyAccentTokens } from '@/styles/themePresets';
import {
  buildHeroQuotePool,
  pickRandomQuoteIndex,
  resolveEffectiveHour,
  resolveHeroTimePeriod,
  type HeroTimePeriod,
} from '@/components/home/homeUtils';
import type { FocusLaunchInput } from '@/types/api';

const HERO_LAST_QUOTE_STORAGE_KEY = 'ai_study_hero_last_quote';
const HERO_QUOTE_ROTATE_MS = 35_000;

export interface HeroLobbyProps {
  /**
   * 开启/返回沉浸专注回调：
   * - 不传参：打开自由专注准备态或返回进行中的会话；
   * - 传入 `15`：点击「先热身 15 分钟」低门槛快捷启动；
   * - 传入对象 `{ taskId, presetMins, taskTitle, goalTitle, autoStart: true }`：一键续学直启。
   */
  onStartFocus?: (input?: FocusLaunchInput) => void;
}

/** 根据四时段匹配对应的线性图标组件。 */
function PeriodIcon({ period }: { period: HeroTimePeriod }) {
  switch (period) {
    case 'morning':
      return <Sunrise className="h-3.5 w-3.5" strokeWidth={2} />;
    case 'afternoon':
      return <Sun className="h-3.5 w-3.5" strokeWidth={2} />;
    case 'evening':
      return <Sunset className="h-3.5 w-3.5" strokeWidth={2} />;
    case 'night':
    default:
      return <MoonStar className="h-3.5 w-3.5" strokeWidth={2} />;
  }
}

export function HeroLobby({ onStartFocus }: HeroLobbyProps) {
  const { brand, backendOnline, homeSummary, setActiveModuleId, showToast } = useApp();
  const { theme, density, accent, uiSettings } = useTheme();

  const [hourState, setHourState] = useState(() => resolveEffectiveHour());
  const [customBgFailed, setCustomBgFailed] = useState(false);
  const [defaultBgFailed, setDefaultBgFailed] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);

  // 每分钟自动校对时段（非 ?_hour 调试模式下），跨越 05/11/18/23 点时自动换景
  useEffect(() => {
    if (hourState.isDebugOverride) return;
    const timer = window.setInterval(() => {
      const next = resolveEffectiveHour();
      setHourState((prev) => (prev.hour === next.hour ? prev : next));
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [hourState.isDebugOverride]);

  // 自定义壁纸配置变化时重置降级标记
  useEffect(() => {
    setCustomBgFailed(false);
  }, [uiSettings.hero_bg_mode, uiSettings.hero_custom_bg]);

  const periodConfig = useMemo(
    () => resolveHeroTimePeriod(hourState.hour),
    [hourState.hour],
  );

  // 动态标语池（品牌动态标语 + 时段专属短句 + 通用反内耗精选），支持随机播放与轻点换句
  const quotePool = useMemo(
    () => buildHeroQuotePool(periodConfig.period, brand.tagline),
    [periodConfig.period, brand.tagline],
  );

  const [quoteIndex, setQuoteIndex] = useState<number>(() => {
    const initialPool = buildHeroQuotePool(periodConfig.period, brand.tagline);
    let excludeIdx: number | undefined;
    try {
      const lastMain = window.sessionStorage.getItem(HERO_LAST_QUOTE_STORAGE_KEY);
      if (lastMain) {
        const matched = initialPool.findIndex((item) => item.main === lastMain);
        if (matched >= 0) excludeIdx = matched;
      }
    } catch {
      // 受限存储环境静默回退
    }
    return pickRandomQuoteIndex(initialPool.length, excludeIdx);
  });
  const [quoteCycleKey, setQuoteCycleKey] = useState<number>(0);
  const isHeroHoveredRef = useRef<boolean>(false);

  const activeQuote = quotePool[quoteIndex % quotePool.length] ?? {
    main: brand.tagline,
    sub: '不必等状态完美，先推开眼前这 15 分钟的门。',
  };

  useEffect(() => {
    try {
      window.sessionStorage.setItem(HERO_LAST_QUOTE_STORAGE_KEY, activeQuote.main);
    } catch {
      // 忽略受限存储异常
    }
  }, [activeQuote.main]);

  const handleNextQuote = useCallback(() => {
    setQuoteIndex((prev) => pickRandomQuoteIndex(quotePool.length, prev % quotePool.length));
    setQuoteCycleKey((prev) => prev + 1);
  }, [quotePool.length]);

  // 轻柔自动轮播（35 秒随机换一句；鼠标悬停在主大厅或系统开启减弱动效时静默暂停，不打扰阅读）
  useEffect(() => {
    if (quotePool.length <= 1) return;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) return;

    const timer = window.setInterval(() => {
      if (isHeroHoveredRef.current || document.hidden) return;
      handleNextQuote();
    }, HERO_QUOTE_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [quotePool.length, handleNextQuote]);

  // 默认插画路径切换时重置兜底失败状态
  useEffect(() => {
    setDefaultBgFailed(false);
  }, [periodConfig.image]);

  const wantsCustomBg =
    uiSettings.hero_bg_mode === 'custom' && uiSettings.hero_custom_bg.trim().length > 0;
  const usingCustomBg = wantsCustomBg && !customBgFailed;
  const activeBgSrc = usingCustomBg
    ? uiSettings.hero_custom_bg.trim()
    : periodConfig.image;

  // 深夜画幅、自定义壁纸或静谧深空主题下，大厅采用深色可读性表面与浅色高对比文字
  const useDarkHeroSurface =
    theme === 'quiet-dark' || periodConfig.isDarkArtwork || usingCustomBg;
  const needsLocalDarkScope = useDarkHeroSurface && theme !== 'quiet-dark';

  // 若在浅色主题下因深夜/自定义壁纸局部启用了 quiet-dark 作用域，同步保留用户自定义主强调色
  useEffect(() => {
    const el = sectionRef.current;
    if (!el) return;
    if (needsLocalDarkScope && accent) {
      applyAccentTokens(el, accent, 'quiet-dark');
    } else {
      applyAccentTokens(el, '', theme);
    }
  }, [needsLocalDarkScope, accent, theme]);

  // 实时学习数据与 Phase 2 目标/续学联动
  const activeSession = homeSummary?.active_session ?? null;
  const resumeHint = homeSummary?.resume_hint ?? null;
  const nextMilestone = homeSummary?.next_milestone ?? null;
  const streakDays = homeSummary?.streak_days ?? 0;
  const todayMins = homeSummary?.today_focus_mins ?? 0;
  const dailyGoal = homeSummary?.daily_goal_mins ?? 90;
  const goalPercent = Math.min(100, Math.round((todayMins / Math.max(dailyGoal, 1)) * 100));
  const goalReached = todayMins >= dailyGoal && dailyGoal > 0;

  // 渐变遮罩全部基于 themes.css 设计令牌动态混色，严禁硬编码散落色值；
  // 左侧 0%–56% 轻柔护眼托底保证文字高对比可读，右侧 64%–100% 保持通透完整呈现窗景与电脑书桌
  const overlayGradient = useMemo(() => {
    if (usingCustomBg) {
      return [
        'linear-gradient(94deg, color-mix(in srgb, var(--bg-canvas) 84%, transparent) 0%, color-mix(in srgb, var(--bg-canvas) 54%, transparent) 48%, color-mix(in srgb, var(--bg-canvas) 16%, transparent) 78%, transparent 100%)',
        'linear-gradient(180deg, color-mix(in srgb, var(--bg-canvas) 10%, transparent) 0%, transparent 55%, color-mix(in srgb, var(--bg-canvas) 28%, transparent) 100%)',
      ].join(', ');
    }
    if (periodConfig.isDarkArtwork) {
      return [
        'linear-gradient(94deg, color-mix(in srgb, var(--bg-canvas) 80%, transparent) 0%, color-mix(in srgb, var(--bg-canvas) 50%, transparent) 38%, color-mix(in srgb, var(--bg-canvas) 16%, transparent) 58%, transparent 72%)',
        'linear-gradient(180deg, transparent 70%, color-mix(in srgb, var(--bg-canvas) 24%, transparent) 100%)',
      ].join(', ');
    }
    if (theme === 'quiet-dark') {
      return [
        'linear-gradient(94deg, color-mix(in srgb, var(--bg-canvas) 92%, transparent) 0%, color-mix(in srgb, var(--bg-canvas) 74%, transparent) 42%, color-mix(in srgb, var(--bg-canvas) 36%, transparent) 66%, color-mix(in srgb, var(--bg-canvas) 18%, transparent) 100%)',
        'linear-gradient(180deg, color-mix(in srgb, var(--bg-canvas) 14%, transparent) 0%, color-mix(in srgb, var(--bg-canvas) 26%, transparent) 100%)',
      ].join(', ');
    }
    // 浅色主题 + 白天/暮色插画：左侧温和托底，右侧 64% 起完全通透，让书桌与窗景毫无遮挡
    return [
      'linear-gradient(94deg, color-mix(in srgb, var(--bg-surface) 88%, transparent) 0%, color-mix(in srgb, var(--bg-surface) 64%, transparent) 38%, color-mix(in srgb, var(--bg-surface) 18%, transparent) 56%, transparent 68%)',
      'linear-gradient(180deg, transparent 74%, color-mix(in srgb, var(--bg-surface) 18%, transparent) 100%)',
    ].join(', ');
  }, [usingCustomBg, periodConfig.isDarkArtwork, theme]);

  // 深色主题下柔和压低白天插画亮度，防止高亮刺眼
  const imageFilter =
    theme === 'quiet-dark' && !periodConfig.isDarkArtwork && !usingCustomBg
      ? 'brightness(0.74) saturate(0.9)'
      : undefined;

  const handlePrimaryFocus = () => {
    if (!onStartFocus) {
      showToast('沉浸专注工作台正在准备中', 'info');
      return;
    }
    if (activeSession) {
      onStartFocus();
      return;
    }
    if (resumeHint) {
      onStartFocus({
        taskId: resumeHint.task_id,
        presetMins: resumeHint.est_mins,
        taskTitle: resumeHint.task_title,
        goalTitle: resumeHint.goal_title,
        autoStart: true,
      });
      return;
    }
    onStartFocus();
  };

  const handleWarmupFocus = () => {
    if (onStartFocus) {
      onStartFocus(15);
      return;
    }
    showToast('沉浸专注工作台正在准备中', 'info');
  };

  // 构建真实目标里程碑芯片后缀（严禁出现“逾期/超时”等红字焦虑文案）
  const milestoneSuffix = useMemo(() => {
    if (!nextMilestone) return null;
    if (nextMilestone.target_date && nextMilestone.days_left !== null) {
      if (nextMilestone.days_left > 0) {
        return `还有 ${nextMilestone.days_left} 天`;
      }
      if (nextMilestone.days_left === 0) {
        return '今天截止';
      }
      return '温和顺延';
    }
    return null;
  }, [nextMilestone]);

  const isCompact = density === 'compact';

  const heroMinHeight = isCompact ? '260px' : '316px';

  return (
    <section
      ref={sectionRef}
      data-tour="home-hero"
      data-theme={needsLocalDarkScope ? 'quiet-dark' : undefined}
      aria-label="学习大厅"
      onMouseEnter={() => {
        isHeroHoveredRef.current = true;
      }}
      onMouseLeave={() => {
        isHeroHoveredRef.current = false;
      }}
      className="relative isolate overflow-hidden"
      style={{
        minHeight: heroMinHeight,
        borderRadius: 'var(--radius-xl)',
        border: '1px solid var(--border-subtle)',
        backgroundColor: 'var(--bg-surface)',
        boxShadow: 'var(--shadow-md)',
        color: 'var(--text-primary)',
      }}
    >
      {/* 底层宽幅插画 / 自定义壁纸：锚定右下角（object-right-bottom），完整呈现书桌、台灯、咖啡与窗景 */}
      {!(defaultBgFailed && !usingCustomBg) && (
        <img
          src={activeBgSrc}
          alt=""
          aria-hidden="true"
          onError={() => {
            if (wantsCustomBg && !customBgFailed) {
              setCustomBgFailed(true);
            } else {
              setDefaultBgFailed(true);
            }
          }}
          className={
            usingCustomBg
              ? 'pointer-events-none absolute inset-0 h-full w-full select-none object-cover object-center transition-opacity duration-500'
              : 'pointer-events-none absolute inset-0 h-full w-full select-none object-cover object-right-bottom transition-opacity duration-500'
          }
          style={{ filter: imageFilter }}
        />
      )}

      {/* 自适应光影渐变遮罩层 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{ background: overlayGradient }}
      />

      {/* 顶部微光细描边，强化桌面原生卡片质感 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--surface-highlight)',
        }}
      />

      {/* 前景内容区：严格集中在左侧留白区（58% 宽度上限），右侧电脑书桌与窗景完全零遮挡 */}
      <div
        className="relative z-10 flex h-full flex-col justify-between"
        style={{
          minHeight: heroMinHeight,
          padding: isCompact ? '20px 24px' : '26px 32px',
        }}
      >
        <div className="flex min-w-0 max-w-[620px] flex-1 flex-col justify-between gap-4 md:max-w-[58%]">
          {/* 顶部问候与状态徽章行 */}
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="surface-glass inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[length:var(--font-size-xs)] font-medium"
              style={{
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <span style={{ color: 'var(--warm-wood)' }}>
                <PeriodIcon period={periodConfig.period} />
              </span>
              <span>{periodConfig.greeting}</span>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3 w-px"
                style={{ backgroundColor: 'var(--border-default)' }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                {periodConfig.periodLabel}
              </span>
            </span>

            <button
              type="button"
              onClick={handleNextQuote}
              title="随机换一句学习短句"
              aria-label="随机换一句学习短句"
              className="surface-glass group inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] active:scale-[0.97]"
              style={{
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <RefreshCw
                className="h-3 w-3 shrink-0 transition-transform duration-300 group-hover:rotate-90"
                style={{ color: 'var(--text-muted)' }}
                strokeWidth={2}
              />
              <span>换一句</span>
            </button>

            {activeSession && (
              <span
                className="surface-glass inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium"
                style={{
                  backgroundColor: 'var(--status-on-soft)',
                  border: '1px solid var(--status-on-border)',
                  color: 'var(--status-on)',
                }}
              >
                <span
                  className="animate-breathe h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--status-on)' }}
                />
                <span>专注进行中 · {activeSession.planned_mins} 分钟</span>
              </span>
            )}

            {!backendOnline && (
              <span
                className="surface-glass inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium"
                style={{
                  backgroundColor: 'var(--status-off-soft)',
                  border: '1px solid var(--status-off-border)',
                  color: 'var(--status-off)',
                }}
              >
                <WifiOff className="h-3.5 w-3.5" strokeWidth={2} />
                <span>本地服务离线</span>
              </span>
            )}
          </div>

          {/* 中央双行阅读标语区：主句加大字号增强气场 + 温润副句填补视觉节奏，彻底消除上空下重 */}
          <div
            key={quoteCycleKey}
            className="hero-quote-enter my-auto flex flex-col py-1.5"
            style={{ gap: isCompact ? '6px' : '10px' }}
          >
            <h2
              className="m-0 font-semibold"
              style={{
                fontSize: isCompact
                  ? 'var(--font-size-hero)'
                  : 'calc(var(--font-size-hero) + 3px)',
                lineHeight: 1.32,
                letterSpacing: '-0.02em',
                color: 'var(--text-primary)',
              }}
              data-selectable="true"
            >
              {activeQuote.main}
            </h2>
            <p
              className="m-0 max-w-[500px] pl-3"
              style={{
                borderLeft: '2.5px solid var(--warm-wood)',
                fontSize: isCompact ? 'var(--font-size-sm)' : 'var(--font-size-base)',
                lineHeight: 1.65,
                color: 'var(--text-secondary)',
              }}
              data-selectable="true"
            >
              {activeQuote.sub}
            </p>
          </div>

          <div className="flex flex-col gap-3.5">
            {/* 行动按钮行：融于左侧视觉区，不遮挡右侧电脑书桌 */}
            <div className="flex flex-wrap items-center gap-2.5">
              {/* 主 CTA 按钮：返回进行中 / 一键续学（带今日首条待办） / 一键开启专注 */}
              <button
                type="button"
                onClick={handlePrimaryFocus}
                title={
                  !activeSession && resumeHint
                    ? `一键续学：${resumeHint.task_title}（预计 ${resumeHint.est_mins} 分钟）`
                    : undefined
                }
                className="group inline-flex max-w-full shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap px-5 font-medium transition-all duration-150 hover:brightness-105 active:scale-[0.985] sm:max-w-[360px]"
                style={
                  activeSession
                    ? {
                        height: 'calc(var(--control-height) + 2px)',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--status-on-soft)',
                        border: '1px solid var(--status-on-border)',
                        color: 'var(--status-on)',
                        boxShadow: 'var(--shadow-xs)',
                      }
                    : {
                        height: 'calc(var(--control-height) + 2px)',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--accent)',
                        color: 'var(--text-on-accent)',
                        boxShadow: 'var(--shadow-sm)',
                      }
                }
              >
                {activeSession ? (
                  <>
                    <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
                      <span
                        className="animate-breathe absolute inset-0 rounded-full"
                        style={{
                          backgroundColor: 'var(--status-on)',
                          opacity: 0.38,
                          transform: 'scale(1.6)',
                        }}
                      />
                      <span
                        className="relative h-2 w-2 rounded-full"
                        style={{ backgroundColor: 'var(--status-on)' }}
                      />
                    </span>
                    <Timer className="h-4 w-4 shrink-0" strokeWidth={2} />
                    <span className="text-[length:var(--font-size-sm)]">
                      返回进行中的专注
                    </span>
                  </>
                ) : resumeHint ? (
                  <>
                    <Play
                      className="h-3.5 w-3.5 shrink-0 fill-current transition-transform duration-150 group-hover:translate-x-[1px]"
                      strokeWidth={2}
                    />
                    <span className="min-w-0 truncate text-[length:var(--font-size-sm)]">
                      一键续学 · {resumeHint.task_title}
                    </span>
                  </>
                ) : (
                  <>
                    <Play
                      className="h-3.5 w-3.5 shrink-0 fill-current transition-transform duration-150 group-hover:translate-x-[1px]"
                      strokeWidth={2}
                    />
                    <span className="text-[length:var(--font-size-sm)]">一键开启专注</span>
                  </>
                )}
              </button>

              {/* 低门槛快捷次按钮：先热身 15 分钟 */}
              <button
                type="button"
                onClick={handleWarmupFocus}
                className="surface-glass inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-4 text-[length:var(--font-size-sm)] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] active:scale-[0.99]"
                style={{
                  height: 'calc(var(--control-height) + 2px)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                  boxShadow: 'var(--shadow-xs)',
                }}
              >
                <Hourglass
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--warm-wood)' }}
                  strokeWidth={1.9}
                />
                <span>先热身 15 分钟</span>
              </button>
            </div>

            {/* 简洁数据微芯片组 */}
            <div className="flex flex-wrap items-center gap-2">
              {/* 芯片 1：连续专注天数 */}
              <div
                className="surface-glass inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                <Flame
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--warm-wood)' }}
                  strokeWidth={2}
                />
                <span>
                  连续专注{' '}
                  <strong className="font-[family-name:var(--font-mono)] font-semibold">
                    {streakDays}
                  </strong>{' '}
                  天
                </span>
              </div>

              {/* 芯片 2：今日专注进度 */}
              <div
                className="surface-glass inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  border: `1px solid ${goalReached ? 'var(--status-on-border)' : 'var(--border-subtle)'}`,
                  color: 'var(--text-primary)',
                }}
              >
                {goalReached ? (
                  <CheckCircle2
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--status-on)' }}
                    strokeWidth={2}
                  />
                ) : (
                  <Clock
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--accent)' }}
                    strokeWidth={2}
                  />
                )}
                <span>
                  今日已完成{' '}
                  <strong className="font-[family-name:var(--font-mono)] font-semibold">
                    {todayMins}
                  </strong>{' '}
                  /{' '}
                  <span className="font-[family-name:var(--font-mono)]">{dailyGoal}</span> 分钟
                  （{goalPercent}%）
                </span>
              </div>

              {/* 芯片 3：真实目标里程碑可点击芯片（点击直达「目标与计划」模块） */}
              <button
                type="button"
                onClick={() => setActiveModuleId('goals')}
                className="surface-glass group inline-flex max-w-[292px] cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
                title={
                  nextMilestone
                    ? `${nextMilestone.title}${milestoneSuffix ? ` · ${milestoneSuffix}` : ''}（点击进入目标与计划）`
                    : '前往目标与计划设定第一个学习目标'
                }
              >
                {nextMilestone ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: nextMilestone.color || 'var(--accent)',
                      }}
                    />
                    <span className="min-w-0 truncate">
                      {milestoneSuffix
                        ? nextMilestone.title
                        : `进行中：${nextMilestone.title}`}
                    </span>
                    {milestoneSuffix && (
                      <span
                        className="shrink-0"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        · {milestoneSuffix}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    <Target
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={1.9}
                    />
                    <span>设定第一个学习目标</span>
                  </>
                )}
                <ChevronRight
                  className="h-3 w-3 shrink-0 transition-transform group-hover:translate-x-0.5"
                  style={{ color: 'var(--text-muted)' }}
                  strokeWidth={2}
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
