/**
 * AI 伴学模式 B：学习复盘周报诊断面板（WeeklyReviewPanel）。
 *
 * 职责：
 * 1. 顶部周期选择器（最近 7 天 / 14 天 / 30 天）与主按钮「生成 AI 深度复盘诊断」，
 *    按周期缓存本次会话已生成的周报避免重复消耗 Token，且每次请求无论成败立即刷新左下角四态健康灯；
 * 2. 未生成前提供扎实的离线本地学习概览（累计专注时长、连续天数、活跃目标进展与认知卡总数），
 *    清晰说明本地 Python 0 Token 聚合真实数据后再交大模型生成诊断；
 * 3. 生成成功后展示高质感复盘周报：周期标头、消耗/耗时徽章、一键复制 Markdown 周报、
 *    6 格核心数字指标卡、活跃目标进度条列表与三大语义令牌诊断卡片（亮点 / 卡点观察 / 下周期建议）；
 * 4. 未配置模型（HTTP 400）或请求异常时优雅展示中文说明与「去配置模型」/「重试」入口。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Award,
  BookMarked,
  CalendarDays,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Flame,
  Lightbulb,
  Loader2,
  RotateCcw,
  Settings,
  Sparkles,
  Target,
  Timer,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { formatLatencyHint } from '@/components/reflection/reflectionUtils';
import {
  buildWeeklyReviewMarkdown,
  copyTextToClipboard,
  formatFocusDuration,
  toSafeNumber,
} from '@/components/copilot/copilotUtils';
import type { AiWeeklyReviewOut, GoalOut } from '@/types/api';
import '@/components/copilot/copilot.css';

export interface WeeklyReviewPanelProps {
  /** 当前活跃学习目标列表（供未生成周报前的离线概览展示） */
  activeGoals: GoalOut[];
  /** 目标列表是否正在加载 */
  goalsLoading: boolean;
  /** 认知卡变更同步序号（随右侧档案库变动实时更新本地认知卡计数） */
  reflectionSyncSeq: number;
}

type ReviewPeriodDays = 7 | 14 | 30;

interface ReviewErrorState {
  status: number;
  detail: string;
}

const PERIOD_OPTIONS: ReadonlyArray<{ days: ReviewPeriodDays; label: string }> = [
  { days: 7, label: '最近 7 天' },
  { days: 14, label: '最近 14 天' },
  { days: 30, label: '最近 30 天' },
];

export function WeeklyReviewPanel({
  activeGoals,
  goalsLoading,
  reflectionSyncSeq,
}: WeeklyReviewPanelProps) {
  const { brand, homeSummary, llmHealth, openSettings, refreshLlmHealth, showToast } = useApp();

  const [selectedDays, setSelectedDays] = useState<ReviewPeriodDays>(7);
  const [reportsByDays, setReportsByDays] = useState<
    Partial<Record<ReviewPeriodDays, AiWeeklyReviewOut>>
  >({});
  const [generating, setGenerating] = useState<boolean>(false);
  const [errorState, setErrorState] = useState<ReviewErrorState | null>(null);
  const [copiedMarkdown, setCopiedMarkdown] = useState<boolean>(false);

  // 本地离线认知卡数量统计（最多拉取 200 条）
  const [localReflectionsCount, setLocalReflectionsCount] = useState<number | null>(null);
  const [localVerifiedCount, setLocalVerifiedCount] = useState<number>(0);

  const mountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<boolean>(false);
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

  // 拉取本地认知卡概览数量（100% 离线 SQLite）
  useEffect(() => {
    let cancelled = false;
    api
      .getReflections({ limit: 200 })
      .then((items) => {
        if (cancelled) return;
        setLocalReflectionsCount(items.length);
        setLocalVerifiedCount(items.filter((it) => it.mastery_level > 0).length);
      })
      .catch(() => {
        // 离线概览计数拉取失败不阻断界面
      });
    return () => {
      cancelled = true;
    };
  }, [reflectionSyncSeq]);

  const currentReport = reportsByDays[selectedDays] ?? null;

  const handleGenerateReview = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setGenerating(true);
    setErrorState(null);

    const targetDays = selectedDays;
    try {
      const result = await api.aiWeeklyReview({ days: targetDays });
      if (!mountedRef.current) return;
      setReportsByDays((prev) => ({
        ...prev,
        [targetDays]: result,
      }));
      showToast(`已生成「${result.period_label}」AI 复盘诊断`, 'success');
    } catch (error) {
      if (!mountedRef.current) return;
      const status = error instanceof ApiError ? error.status : 0;
      const detail = getFriendlyErrorMessage(
        error,
        '生成学习复盘周报失败，请检查模型配置或稍后重试',
      );
      setErrorState({ status, detail });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setGenerating(false);
      }
      // 无论成败立即联动刷新左下角四态健康灯
      void refreshLlmHealth();
    }
  }, [refreshLlmHealth, selectedDays, showToast]);

  const handleCopyMarkdown = useCallback(async () => {
    if (!currentReport) return;
    const markdown = buildWeeklyReviewMarkdown(currentReport, brand.display_name);
    const ok = await copyTextToClipboard(markdown);
    if (!ok) {
      showToast('当前环境暂不支持自动复制，请稍后重试', 'warning');
      return;
    }
    setCopiedMarkdown(true);
    showToast('已复制 Markdown 格式学习周报，可直接粘贴到日记或笔记', 'success');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopiedMarkdown(false);
      }
    }, 2000);
  }, [brand.display_name, currentReport, showToast]);

  // 聚合生成成功后的核心指标卡数据
  const reportMetrics = useMemo(() => {
    if (!currentReport) return null;
    const s = currentReport.stats_summary ?? {};
    const days = toSafeNumber(s.days, selectedDays);
    const totalFocusMins = toSafeNumber(s.total_focus_mins, 0);
    const activeDays = toSafeNumber(s.active_days, 0);
    const avgDailyMins = toSafeNumber(s.avg_daily_mins, 0);
    const completedSessions = toSafeNumber(s.completed_sessions, 0);
    const totalSessions = toSafeNumber(s.total_sessions, completedSessions);
    const completedTasks = toSafeNumber(s.completed_tasks, 0);
    const reflectionsCount = toSafeNumber(s.reflections_count, 0);
    const goalsProgress = Array.isArray(s.goals_progress) ? s.goals_progress : [];

    return {
      days,
      totalFocusMins,
      activeDays,
      avgDailyMins,
      completedSessions,
      totalSessions,
      completedTasks,
      reflectionsCount,
      goalsProgress,
    };
  }, [currentReport, selectedDays]);

  const showConfigShortcut =
    errorState !== null &&
    (errorState.status === 400 || errorState.status === 502 || llmHealth?.status === 'off');

  return (
    <div className="flex flex-col" style={{ gap: 'var(--space-gap)' }}>
      {/* ==================== 顶部周期选择器与触发控制栏 ==================== */}
      <section
        aria-label="复盘周期选择与生成控制"
        className="surface-card flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5"
      >
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-medium">
            <CalendarDays
              className="h-4 w-4"
              style={{ color: 'var(--accent)' }}
              strokeWidth={2}
            />
            <span style={{ color: 'var(--text-secondary)' }}>统计周期</span>
          </div>

          {/* 周期切换胶囊 */}
          <div
            role="radiogroup"
            aria-label="复盘统计天数"
            className="inline-flex items-center gap-1 p-1"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {PERIOD_OPTIONS.map((opt) => {
              const active = selectedDays === opt.days;
              return (
                <button
                  key={opt.days}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={generating}
                  onClick={() => {
                    setSelectedDays(opt.days);
                    setErrorState(null);
                  }}
                  className="cursor-pointer px-3 py-1 text-[length:var(--font-size-xs)] font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-60"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    boxShadow: active ? 'var(--shadow-xs)' : 'none',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 主触发按钮 */}
        <button
          type="button"
          onClick={() => void handleGenerateReview()}
          disabled={generating}
          className="inline-flex cursor-pointer items-center gap-2 px-4 py-2 text-[length:var(--font-size-sm)] font-semibold transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-65"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          {generating ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2.2} />
              <span>正在本地聚合数据并生成诊断…</span>
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" strokeWidth={2} />
              <span>{currentReport ? '重新生成 AI 深度复盘诊断' : '生成 AI 深度复盘诊断'}</span>
            </>
          )}
        </button>
      </section>

      {/* ==================== 异常与未配置模型优雅提示卡片 ==================== */}
      {errorState && (
        <div
          role="alert"
          className="copilot-reveal flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor:
              errorState.status === 400 ? 'var(--status-off-soft)' : 'var(--status-bad-soft)',
            border: `1px solid ${
              errorState.status === 400 ? 'var(--status-off-border)' : 'var(--status-bad-border)'
            }`,
            color: errorState.status === 400 ? 'var(--status-off)' : 'var(--status-bad)',
          }}
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
            <span className="leading-relaxed">{errorState.detail}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {showConfigShortcut && (
              <button
                type="button"
                onClick={() => openSettings('llm')}
                className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 font-semibold transition-opacity hover:opacity-90"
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
            <button
              type="button"
              onClick={() => void handleGenerateReview()}
              disabled={generating}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
              <span>重试</span>
            </button>
          </div>
        </div>
      )}

      {/* ==================== 视图分支：已生成周报 vs 离线本地概览 ==================== */}
      {currentReport && reportMetrics ? (
        <div className="copilot-reveal flex flex-col" style={{ gap: 'var(--space-gap)' }}>
          {/* 1. 周报标题、消耗指标与一键复制 Markdown */}
          <section className="surface-card flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  className="m-0 font-semibold tracking-tight"
                  style={{
                    fontSize: 'var(--font-size-title)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {currentReport.period_label}
                </h2>
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--status-on-soft)',
                    color: 'var(--status-on)',
                  }}
                >
                  <CheckCircle2 className="h-3 w-3" strokeWidth={2.2} />
                  <span>本地 0 Token 真实聚合</span>
                </span>
              </div>

              <div
                className="flex flex-wrap items-center gap-3 text-[length:var(--font-size-xs)] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="inline-flex items-center gap-1">
                  <Zap className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>本次消耗 {currentReport.total_tokens} Tokens</span>
                </span>
                {formatLatencyHint(currentReport.latency_ms) && (
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>耗时 {formatLatencyHint(currentReport.latency_ms)}</span>
                  </span>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: copiedMarkdown ? 'var(--status-on-soft)' : 'var(--bg-surface-elevated)',
                border: `1px solid ${copiedMarkdown ? 'var(--status-on-border)' : 'var(--border-default)'}`,
                color: copiedMarkdown ? 'var(--status-on)' : 'var(--text-primary)',
              }}
            >
              {copiedMarkdown ? (
                <>
                  <Check className="h-3.5 w-3.5" strokeWidth={2.2} />
                  <span>已复制 Markdown 周报</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.9} />
                  <span>一键复制 Markdown 周报</span>
                </>
              )}
            </button>
          </section>

          {/* 2. 核心数字指标卡网格（直接消费 stats_summary） */}
          <section
            aria-label="周期核心统计指标"
            className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
          >
            {[
              {
                label: '周期总专注',
                value: `${reportMetrics.totalFocusMins}`,
                unit: '分钟',
                sub: formatFocusDuration(reportMetrics.totalFocusMins),
                icon: Timer,
              },
              {
                label: '活跃天数',
                value: `${reportMetrics.activeDays}`,
                unit: `/ ${reportMetrics.days} 天`,
                sub: '有真实学习记录',
                icon: Flame,
              },
              {
                label: '日均专注',
                value: Number.isInteger(reportMetrics.avgDailyMins)
                  ? `${reportMetrics.avgDailyMins}`
                  : reportMetrics.avgDailyMins.toFixed(1),
                unit: '分钟',
                sub: '按周期天数均摊',
                icon: Activity,
              },
              {
                label: '完成专注段',
                value: `${reportMetrics.completedSessions}`,
                unit: '段',
                sub:
                  reportMetrics.totalSessions > reportMetrics.completedSessions
                    ? `共启动 ${reportMetrics.totalSessions} 段`
                    : '完整结算段数',
                icon: CheckCircle2,
              },
              {
                label: '完成任务数',
                value: `${reportMetrics.completedTasks}`,
                unit: '项',
                sub: '已勾选行动微任务',
                icon: Target,
              },
              {
                label: '沉淀认知卡',
                value: `${reportMetrics.reflectionsCount}`,
                unit: '条',
                sub: '周期内小结与卡片',
                icon: BookMarked,
              },
            ].map((metric) => {
              const Icon = metric.icon;
              return (
                <div
                  key={metric.label}
                  className="surface-card flex flex-col justify-between p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="text-[length:var(--font-size-xs)] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {metric.label}
                    </span>
                    <Icon
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                  </div>
                  <div className="mt-2.5 flex items-baseline gap-1 tabular-nums">
                    <span
                      className="text-[22px] font-bold tracking-tight"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {metric.value}
                    </span>
                    <span
                      className="text-[length:var(--font-size-xs)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {metric.unit}
                    </span>
                  </div>
                  <div
                    className="mt-1 truncate text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {metric.sub}
                  </div>
                </div>
              );
            })}
          </section>

          {/* 3. 各活跃目标进度条列表（stats_summary.goals_progress 非空时渲染） */}
          {reportMetrics.goalsProgress.length > 0 && (
            <section
              aria-label="活跃目标进度概览"
              className="surface-card space-y-3 p-5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Target
                    className="h-4 w-4"
                    style={{ color: 'var(--accent)' }}
                    strokeWidth={2}
                  />
                  <h3
                    className="m-0 text-[length:var(--font-size-base)] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    活跃目标进展
                  </h3>
                </div>
                <span
                  className="text-[length:var(--font-size-xs)] tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  共 {reportMetrics.goalsProgress.length} 个进行中目标
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {reportMetrics.goalsProgress.map((goal) => {
                  const pct =
                    goal.total_tasks > 0
                      ? Math.min(100, Math.round((goal.completed_tasks / goal.total_tasks) * 100))
                      : 0;
                  return (
                    <div
                      key={goal.id}
                      className="space-y-2 p-3.5"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--bg-surface-subtle)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div
                            className="truncate text-[length:var(--font-size-sm)] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {goal.title}
                          </div>
                          {goal.current_stage && (
                            <div
                              className="mt-0.5 truncate text-[11.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              当前阶段：{goal.current_stage}
                            </div>
                          )}
                        </div>
                        {typeof goal.days_left === 'number' && (
                          <span
                            className="shrink-0 px-2 py-0.5 text-[11px] font-medium tabular-nums"
                            style={{
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor:
                                goal.days_left < 0
                                  ? 'var(--status-off-soft)'
                                  : 'var(--bg-surface)',
                              color:
                                goal.days_left < 0
                                  ? 'var(--status-off)'
                                  : 'var(--text-secondary)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            {goal.days_left >= 0
                              ? `剩 ${goal.days_left} 天`
                              : `超期 ${Math.abs(goal.days_left)} 天`}
                          </span>
                        )}
                      </div>

                      {/* 进度条 */}
                      <div
                        className="h-2 w-full overflow-hidden"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--bg-surface)',
                        }}
                      >
                        <div
                          className="h-full transition-all duration-300"
                          style={{
                            width: `${pct}%`,
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor:
                              pct >= 100 ? 'var(--status-on)' : 'var(--accent)',
                          }}
                        />
                      </div>

                      <div
                        className="flex items-center justify-between text-[11.5px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>
                          任务 {goal.completed_tasks} / {goal.total_tasks}（{pct}%）
                        </span>
                        <span>累计专注 {goal.total_focus_mins} 分钟</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 4. 三大结构化诊断卡片（全走设计令牌语义色） */}
          <section
            aria-label="AI 结构化诊断建议"
            className="grid grid-cols-1 gap-4 lg:grid-cols-3"
          >
            {/* 卡片 1：周期亮点 */}
            <article
              className="copilot-review-card-positive flex flex-col p-5"
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <div className="mb-3 flex items-center gap-2">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-on-soft)',
                    color: 'var(--status-on)',
                  }}
                >
                  <Award className="h-4 w-4" strokeWidth={2} />
                </span>
                <h3
                  className="m-0 text-[length:var(--font-size-base)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  周期亮点
                </h3>
              </div>

              <ul
                data-selectable="true"
                className="m-0 flex-1 space-y-2.5 p-0 text-[length:var(--font-size-sm)] leading-[1.68]"
                style={{ listStyle: 'none', color: 'var(--text-primary)' }}
              >
                {(currentReport.highlights.length > 0
                  ? currentReport.highlights
                  : ['本周期保持了学习记录，每一段专注都在为长期复利打底。']
                ).map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span
                      className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--status-on)' }}
                    />
                    <span className="break-words">{item}</span>
                  </li>
                ))}
              </ul>
            </article>

            {/* 卡片 2：卡点与节奏观察 */}
            <article
              className="copilot-review-card-observe flex flex-col p-5"
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <div className="mb-3 flex items-center gap-2">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-off-soft)',
                    color: 'var(--status-off)',
                  }}
                >
                  <TrendingUp className="h-4 w-4" strokeWidth={2} />
                </span>
                <h3
                  className="m-0 text-[length:var(--font-size-base)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  卡点与节奏观察
                </h3>
              </div>

              <ul
                data-selectable="true"
                className="m-0 flex-1 space-y-2.5 p-0 text-[length:var(--font-size-sm)] leading-[1.68]"
                style={{ listStyle: 'none', color: 'var(--text-primary)' }}
              >
                {(currentReport.bottlenecks.length > 0
                  ? currentReport.bottlenecks
                  : ['目前节奏相对平稳，注意避免单日透支，保持可持续的小步高频。']
                ).map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span
                      className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--status-off)' }}
                    />
                    <span className="break-words">{item}</span>
                  </li>
                ))}
              </ul>
            </article>

            {/* 卡片 3：下周期微调建议 */}
            <article
              className="copilot-review-card-action flex flex-col p-5"
              style={{ borderRadius: 'var(--radius-lg)' }}
            >
              <div className="mb-3 flex items-center gap-2">
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  <Lightbulb className="h-4 w-4" strokeWidth={2} />
                </span>
                <h3
                  className="m-0 text-[length:var(--font-size-base)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  下周期微调建议
                </h3>
              </div>

              <ol
                data-selectable="true"
                className="m-0 flex-1 space-y-2.5 p-0 text-[length:var(--font-size-sm)] leading-[1.68]"
                style={{ listStyle: 'none', color: 'var(--text-primary)' }}
              >
                {(currentReport.next_week_tips.length > 0
                  ? currentReport.next_week_tips
                  : ['每天先开启 1 段 25 分钟微专注，收工后花 10 秒写下核心心得。']
                ).map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span
                      className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center text-[11px] font-semibold tabular-nums"
                      style={{
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                    >
                      {idx + 1}
                    </span>
                    <span className="break-words">{item}</span>
                  </li>
                ))}
              </ol>
            </article>
          </section>
        </div>
      ) : (
        /* ==================== 未生成前的扎实离线本地学习概览 ==================== */
        <div className="copilot-reveal flex flex-col" style={{ gap: 'var(--space-gap)' }}>
          {/* 本地 0 Token 聚合原理温和说明卡 */}
          <section
            className="surface-card flex flex-wrap items-center justify-between gap-4 p-5"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--accent-soft) 22%, var(--bg-surface))',
              borderColor: 'var(--accent-border)',
            }}
          >
            <div className="min-w-0 max-w-[760px] space-y-1.5">
              <div className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                <Sparkles
                  className="h-3.5 w-3.5"
                  style={{ color: 'var(--accent)' }}
                  strokeWidth={2}
                />
                <span style={{ color: 'var(--accent)' }}>本地 0 Token 精准汇总 · 大模型只做关键诊断</span>
              </div>
              <h2
                className="m-0 font-semibold tracking-tight"
                style={{
                  fontSize: 'var(--font-size-title)',
                  color: 'var(--text-primary)',
                }}
              >
                离线本地学习概览
              </h2>
              <p
                className="m-0 text-[length:var(--font-size-sm)] leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                下方数据 100% 来自本地数据库实时统计。点击上方「生成 AI 深度复盘诊断」后，将先由本地 Python 在 0 Token 消耗下聚合最近 {selectedDays} 天的真实专注、任务与认知卡数据，再交由大模型输出周期亮点、卡点观察与下周期微调建议。
              </p>
            </div>

            {llmHealth?.status === 'off' && (
              <button
                type="button"
                onClick={() => openSettings('llm')}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <Settings className="h-3.5 w-3.5" strokeWidth={2} />
                <span>去配置大模型</span>
              </button>
            )}
          </section>

          {/* 4 格离线本地核心快照 */}
          <section
            aria-label="离线本地核心数据快照"
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
          >
            {[
              {
                label: '累计专注时长',
                value: formatFocusDuration(homeSummary?.total_focus_mins ?? 0),
                sub: `今日已专注 ${homeSummary?.today_focus_mins ?? 0} 分钟 · 共完成 ${homeSummary?.completed_sessions ?? 0} 段`,
                icon: Timer,
              },
              {
                label: '连续专注天数',
                value: `${homeSummary?.streak_days ?? 0} 天`,
                sub: `每日目标 ${homeSummary?.daily_goal_mins ?? 60} 分钟`,
                icon: Flame,
              },
              {
                label: '进行中学习目标',
                value: goalsLoading ? '…' : `${activeGoals.length} 个`,
                sub:
                  activeGoals.length > 0
                    ? `最近推进：${activeGoals[0].title}`
                    : '可在「目标与计划」页新建目标',
                icon: Target,
              },
              {
                label: '沉淀认知卡',
                value: localReflectionsCount === null ? '…' : `${localReflectionsCount} 条`,
                sub:
                  localReflectionsCount !== null
                    ? `其中 ${localVerifiedCount} 条已完成 AI 费曼验收`
                    : '正在统计本地档案库',
                icon: BookMarked,
              },
            ].map((card) => {
              const Icon = card.icon;
              return (
                <div
                  key={card.label}
                  className="surface-card flex flex-col justify-between p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="text-[length:var(--font-size-xs)] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {card.label}
                    </span>
                    <Icon
                      className="h-4 w-4 shrink-0"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={1.9}
                    />
                  </div>
                  <div
                    className="mt-2.5 text-[20px] font-bold tracking-tight tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {card.value}
                  </div>
                  <div
                    className="mt-1 truncate text-[11.5px]"
                    style={{ color: 'var(--text-muted)' }}
                    title={card.sub}
                  >
                    {card.sub}
                  </div>
                </div>
              );
            })}
          </section>

          {/* 活跃目标离线概览清单 */}
          <section className="surface-card space-y-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Target
                  className="h-4 w-4"
                  style={{ color: 'var(--warm-wood)' }}
                  strokeWidth={2}
                />
                <h3
                  className="m-0 text-[length:var(--font-size-base)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  活跃目标本地概览
                </h3>
              </div>
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                生成复盘时将自动纳入周期对比
              </span>
            </div>

            {goalsLoading ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {[0, 1].map((idx) => (
                  <div
                    key={idx}
                    className="h-20 animate-pulse"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                    }}
                  />
                ))}
              </div>
            ) : activeGoals.length === 0 ? (
              <div
                className="px-4 py-6 text-center text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  color: 'var(--text-muted)',
                }}
              >
                当前暂无进行中的学习目标；即使不建目标，只要有专注记录或收工小结，同样可以生成周期复盘诊断。
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {activeGoals.map((goal) => {
                  const pct =
                    goal.total_tasks > 0
                      ? Math.min(100, Math.round((goal.completed_tasks / goal.total_tasks) * 100))
                      : 0;
                  return (
                    <div
                      key={goal.id}
                      className="space-y-2 p-3.5"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--bg-surface-subtle)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: goal.color || 'var(--accent)' }}
                          />
                          <span
                            className="truncate text-[length:var(--font-size-sm)] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {goal.title}
                          </span>
                        </div>
                        {goal.current_stage && (
                          <span
                            className="shrink-0 truncate text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {goal.current_stage}
                          </span>
                        )}
                      </div>

                      <div
                        className="h-1.5 w-full overflow-hidden"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--bg-surface)',
                        }}
                      >
                        <div
                          className="h-full"
                          style={{
                            width: `${pct}%`,
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: goal.color || 'var(--accent)',
                          }}
                        />
                      </div>

                      <div
                        className="flex items-center justify-between text-[11.5px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>
                          任务 {goal.completed_tasks}/{goal.total_tasks}（{pct}%）
                        </span>
                        <span>累计专注 {goal.total_focus_mins} 分钟</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
