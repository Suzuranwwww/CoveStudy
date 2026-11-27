/**
 * 「AI 30 秒拆计划（勾删选择题）」弹窗组件（AiPlanBreakdownModal）。
 *
 * 职责：
 * 1. 预填当前目标名称、补充说明与截止日，用户仅需微调每日可用时长与可选当前基础，
 *    点击「生成行动建议」调用只读接口 `POST /api/ai/plan-breakdown`；
 * 2. 每次 AI 调用完成（无论成败）后立即刷新 `refreshLlmHealth()` 联动左下角四态健康灯；
 * 3. 若未配置激活模型（HTTP 400），呈现温润引导卡片并提供「前往配置模型」直达 `openSettings('llm')`；
 * 4. 拿到 `stage_summary` 与 `tasks` 后进入「勾删选择题」确认态：默认全选，每条可勾选剔除、
 *    内联改标题/分钟数/计划日（自动把 `day_offset` 换算为本地 `YYYY-MM-DD`）；
 * 5. 点击「采纳选中项（N 条）」调 `POST /api/tasks/batch` 原子落盘，并可选一键同步更新目标当前阶段。
 */

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  Loader2,
  Puzzle,
  RotateCcw,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { getLocalTodayParts } from '@/components/home/homeUtils';
import {
  addDaysToLocalDateStr,
  clampDailyMins,
  clampTaskEstMins,
} from '@/components/goals/goalUtils';
import type {
  AiPlanBreakdownOut,
  GoalOut,
  GoalSkillOut,
  TaskBatchItemIn,
} from '@/types/api';

interface DraftPlanTask {
  key: string;
  selected: boolean;
  title: string;
  stage_label: string;
  est_mins: number;
  planned_date: string;
}

export interface AiPlanBreakdownModalProps {
  /** 弹窗开关 */
  open: boolean;
  /** 当前正在拆解的学习目标 */
  goal: GoalOut | null;
  /** 当前目标已激活的专属 Skill（用于极轻提示即将注入哪些专属方法论） */
  activeGoalSkills?: GoalSkillOut[];
  /** 每日可用时长默认值（通常源自 homeSummary.daily_goal_mins） */
  defaultDailyMins: number;
  /** 关闭弹窗 */
  onClose: () => void;
  /** 成功批量采纳后回调，交由父组件刷新目标/任务与首页汇总 */
  onAdopted: (adoptedCount: number, updatedStage: boolean) => void;
}

const DAILY_MINS_PRESETS = [30, 60, 90, 120] as const;

export function AiPlanBreakdownModal({
  open,
  goal,
  activeGoalSkills = [],
  defaultDailyMins,
  onClose,
  onAdopted,
}: AiPlanBreakdownModalProps) {
  const { openSettings, refreshLlmHealth } = useApp();

  const [step, setStep] = useState<'config' | 'review'>('config');

  // 阶段 1：配置表单
  const [goalTitle, setGoalTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [targetDate, setTargetDate] = useState<string>('');
  const [dailyMins, setDailyMins] = useState<number>(60);
  const [currentLevel, setCurrentLevel] = useState<string>('');

  // 生成与错误状态
  const [generating, setGenerating] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [unconfiguredNotice, setUnconfiguredNotice] = useState<string | null>(null);

  // 阶段 2：勾删选择题状态
  const [planResult, setPlanResult] = useState<AiPlanBreakdownOut | null>(null);
  const [draftTasks, setDraftTasks] = useState<DraftPlanTask[]>([]);
  const [syncStage, setSyncStage] = useState<boolean>(true);
  const [adopting, setAdopting] = useState<boolean>(false);

  // 每次打开弹窗时按当前目标预填并重置状态
  useEffect(() => {
    if (!open || !goal) return;
    setStep('config');
    setGoalTitle(goal.title);
    setDescription(goal.description ?? '');
    setTargetDate(goal.target_date ?? '');
    setDailyMins(clampDailyMins(defaultDailyMins, 60));
    setCurrentLevel('');
    setGenerating(false);
    setErrorMessage(null);
    setUnconfiguredNotice(null);
    setPlanResult(null);
    setDraftTasks([]);
    setSyncStage(goal.current_stage.trim().length === 0);
    setAdopting(false);
  }, [open, goal, defaultDailyMins]);

  // Esc 快捷关闭（请求中防误关）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !generating && !adopting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, generating, adopting, onClose]);

  const selectedCount = useMemo(
    () => draftTasks.filter((item) => item.selected).length,
    [draftTasks],
  );

  if (!open || !goal) return null;

  /** 调用后端只读接口生成拆解建议，结束后无条件刷新健康灯。 */
  const handleGenerate = async (event?: FormEvent) => {
    if (event) event.preventDefault();
    const trimmedTitle = goalTitle.trim();
    if (!trimmedTitle) {
      setErrorMessage('请确认学习目标名称后再生成拆解建议');
      return;
    }

    setGenerating(true);
    setErrorMessage(null);
    setUnconfiguredNotice(null);

    try {
      const res = await api.aiPlanBreakdown({
        goal_id: goal.id,
        goal_title: trimmedTitle,
        description: description.trim(),
        target_date: targetDate.trim() || null,
        daily_mins: clampDailyMins(dailyMins, 60),
        current_level: currentLevel.trim(),
      });

      const todayStr = getLocalTodayParts().dateStr;
      const drafts: DraftPlanTask[] = res.tasks.map((item, index) => ({
        key: `${Date.now()}-${index}`,
        selected: true,
        title: item.title,
        stage_label: item.stage_label || '',
        est_mins: clampTaskEstMins(item.est_mins, 25),
        planned_date: addDaysToLocalDateStr(todayStr, item.day_offset),
      }));

      setPlanResult(res);
      setDraftTasks(drafts);
      setSyncStage(
        goal.current_stage.trim().length === 0 && res.stage_summary.trim().length > 0,
      );
      setStep('review');
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        setUnconfiguredNotice(
          err.detail ||
            '请先在「偏好设置 → 大模型连接」中配置并启用模型，离线核心功能仍可正常使用',
        );
      } else {
        setErrorMessage(
          getFriendlyErrorMessage(err, 'AI 拆解计划暂时未能生成，请稍后重试或调整模型设置'),
        );
      }
    } finally {
      setGenerating(false);
      // 无论成功或失败，均刷新侧边栏左下角四态模型健康灯
      void refreshLlmHealth();
    }
  };

  /** 批量原子落盘用户勾选保留的微行动，并可选同步目标当前阶段。 */
  const handleAdoptSelected = async () => {
    const chosen = draftTasks.filter((item) => item.selected);
    if (chosen.length === 0) {
      setErrorMessage('请至少保留 1 条行动项后再采纳');
      return;
    }

    const sanitizedTasks: TaskBatchItemIn[] = [];
    for (const item of chosen) {
      const titleText = item.title.trim();
      if (!titleText) {
        setErrorMessage('选中项中存在空白标题，请补充标题或取消勾选该项');
        return;
      }
      sanitizedTasks.push({
        title: titleText.slice(0, 120),
        stage_label: item.stage_label.trim(),
        planned_date: item.planned_date.trim() || null,
        est_mins: clampTaskEstMins(item.est_mins, 25),
      });
    }

    setAdopting(true);
    setErrorMessage(null);

    try {
      await api.batchCreateTasks({
        goal_id: goal.id,
        tasks: sanitizedTasks,
      });

      let stageUpdated = false;
      const summaryText = planResult?.stage_summary.trim() ?? '';
      if (syncStage && summaryText) {
        try {
          await api.updateGoal(goal.id, {
            current_stage: summaryText.slice(0, 80),
          });
          stageUpdated = true;
        } catch {
          // 行动项已原子落盘成功，阶段同步失败不阻塞主流程
        }
      }

      onAdopted(sanitizedTasks.length, stageUpdated);
      onClose();
    } catch (err) {
      setErrorMessage(
        getFriendlyErrorMessage(err, '保存选中行动项失败，请确认日期格式后重试'),
      );
    } finally {
      setAdopting(false);
    }
  };

  const toggleAllSelection = (selectAll: boolean) => {
    setDraftTasks((prev) => prev.map((item) => ({ ...item, selected: selectAll })));
  };

  const updateDraftItem = (key: string, patch: Partial<DraftPlanTask>) => {
    setDraftTasks((prev) =>
      prev.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  };

  const handleGoToLlmSettings = () => {
    onClose();
    openSettings('llm');
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ai-plan-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      style={{
        backgroundColor: 'var(--bg-overlay)',
        backdropFilter: 'blur(5px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !generating && !adopting) {
          onClose();
        }
      }}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-[680px] flex-col overflow-hidden"
        style={{
          borderRadius: 'var(--radius-xl)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
          color: 'var(--text-primary)',
        }}
      >
        {/* 弹窗顶栏 */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <Sparkles className="h-4.5 w-4.5" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2
                id="ai-plan-modal-title"
                className="m-0 truncate text-[15.5px] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {step === 'config'
                  ? 'AI 30 秒拆计划'
                  : '勾选确认行动建议（选择题）'}
              </h2>
              <p
                className="mt-0.5 mb-0 truncate text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                {step === 'config'
                  ? 'AI 先给出小步可执行的草稿，不会直接改动你的清单，由你勾删后再保存'
                  : '默认全选，可取消勾选不需要的步骤，或直接微调标题、时长与计划日'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={generating || adopting}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        {/* 弹窗滚动内容区 */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {step === 'config' ? (
            <form
              id="ai-plan-config-form"
              onSubmit={(e) => void handleGenerate(e)}
              className="flex flex-col gap-4"
            >
              {/* 未配置激活模型时的温润引导卡片（HTTP 400） */}
              {unconfiguredNotice && (
                <div
                  className="flex flex-col gap-3 p-4"
                  style={{
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--warm-wood-soft)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <div className="flex items-start gap-3">
                    <span
                      className="flex h-9 w-9 shrink-0 items-center justify-center"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--warm-wood)',
                        boxShadow: 'var(--shadow-xs)',
                      }}
                    >
                      <Cpu className="h-4.5 w-4.5" strokeWidth={1.9} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p
                        className="m-0 text-[length:var(--font-size-sm)] font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        尚未启用大模型连接
                      </p>
                      <p
                        className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {unconfiguredNotice}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={onClose}
                      className="cursor-pointer px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      先手动添加任务
                    </button>
                    <button
                      type="button"
                      onClick={handleGoToLlmSettings}
                      className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--accent)',
                        color: 'var(--text-on-accent)',
                        boxShadow: 'var(--shadow-xs)',
                      }}
                    >
                      <Settings className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>前往配置模型</span>
                    </button>
                  </div>
                </div>
              )}

              {/* 当前目标已启用专属 Skill 时的极轻单行提示 */}
              {activeGoalSkills.length > 0 && (
                <div
                  className="flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <Puzzle className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span className="truncate">
                    将结合本目标专属 Skill：
                    <strong className="font-semibold">
                      {activeGoalSkills.map((item) => item.skill.name).join('、')}
                    </strong>{' '}
                    进行拆解
                  </span>
                </div>
              )}

              {/* 目标名称 */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="ai-goal-title"
                  className="text-[length:var(--font-size-xs)] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  目标名称
                </label>
                <input
                  id="ai-goal-title"
                  type="text"
                  maxLength={120}
                  disabled={generating}
                  value={goalTitle}
                  onChange={(e) => setGoalTitle(e.target.value)}
                  className="w-full px-3.5 py-2 text-[length:var(--font-size-sm)] font-medium outline-none disabled:opacity-65"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              {/* 目标补充说明 */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="ai-goal-desc"
                  className="text-[length:var(--font-size-xs)] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  目标说明与重点范围（可选）
                </label>
                <textarea
                  id="ai-goal-desc"
                  rows={2}
                  maxLength={1000}
                  disabled={generating}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="例如：侧重动手敲代码和小型数据集练习，不需要推导繁琐公式"
                  className="w-full resize-none px-3.5 py-2 text-[length:var(--font-size-sm)] leading-relaxed outline-none disabled:opacity-65"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              {/* 每日可用时长 + 截止日期 */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="ai-daily-mins"
                    className="inline-flex items-center gap-1 text-[length:var(--font-size-xs)] font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Clock className="h-3.5 w-3.5" strokeWidth={1.85} />
                    <span>每日可用学习时长（分钟）</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="ai-daily-mins"
                      type="number"
                      min={10}
                      max={720}
                      step={5}
                      disabled={generating}
                      value={dailyMins}
                      onChange={(e) => setDailyMins(Number(e.target.value))}
                      className="w-24 px-3 py-1.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-semibold outline-none disabled:opacity-65"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <div className="flex flex-wrap items-center gap-1">
                      {DAILY_MINS_PRESETS.map((mins) => {
                        const active = dailyMins === mins;
                        return (
                          <button
                            key={mins}
                            type="button"
                            disabled={generating}
                            onClick={() => setDailyMins(mins)}
                            className="cursor-pointer px-2 py-1 font-[family-name:var(--font-mono)] text-[11px] font-medium transition-colors"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: active
                                ? 'var(--accent-soft)'
                                : 'var(--bg-surface-subtle)',
                              border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                              color: active ? 'var(--accent)' : 'var(--text-secondary)',
                            }}
                          >
                            {mins}m
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="ai-target-date"
                      className="inline-flex items-center gap-1 text-[length:var(--font-size-xs)] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Calendar className="h-3.5 w-3.5" strokeWidth={1.85} />
                      <span>期望截止日（可选）</span>
                    </label>
                    {targetDate && !generating && (
                      <button
                        type="button"
                        onClick={() => setTargetDate('')}
                        className="cursor-pointer text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        清空
                      </button>
                    )}
                  </div>
                  <input
                    id="ai-target-date"
                    type="date"
                    disabled={generating}
                    value={targetDate}
                    onChange={(e) => setTargetDate(e.target.value)}
                    className="w-full px-3 py-1.5 text-[length:var(--font-size-sm)] outline-none disabled:opacity-65"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              </div>

              {/* 当前基础（可选） */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="ai-current-level"
                  className="text-[length:var(--font-size-xs)] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  当前基础情况（可选，便于控制微行动颗粒度）
                </label>
                <input
                  id="ai-current-level"
                  type="text"
                  maxLength={200}
                  disabled={generating}
                  value={currentLevel}
                  onChange={(e) => setCurrentLevel(e.target.value)}
                  placeholder="例如：零基础刚起步 / 已学过基础语法，想进入综合练习"
                  className="w-full px-3.5 py-2 text-[length:var(--font-size-sm)] outline-none disabled:opacity-65"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              {/* 生成中等待提示 */}
              {generating && (
                <div
                  className="flex items-center gap-3 px-4 py-3 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <Loader2
                    className="h-4 w-4 shrink-0 animate-spin"
                    style={{ color: 'var(--accent)' }}
                    strokeWidth={2.2}
                  />
                  <span>
                    正在为你拆解低门槛、单次可完成的微行动建议，通常需要几秒至十余秒，请稍候…
                  </span>
                </div>
              )}

              {/* 普通错误提示 */}
              {errorMessage && (
                <div
                  role="alert"
                  className="flex items-start gap-2 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-bad-soft)',
                    border: '1px solid var(--status-bad-border)',
                    color: 'var(--status-bad)',
                  }}
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span className="leading-relaxed">{errorMessage}</span>
                </div>
              )}
            </form>
          ) : (
            <div className="flex flex-col gap-4">
              {/* AI 阶段路线摘要卡 + 同步阶段勾选项 */}
              {planResult && (
                <div
                  className="flex flex-col gap-2.5 p-4"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>建议学习路线摘要</span>
                    </span>
                    <span
                      className="font-[family-name:var(--font-mono)] text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {(planResult.latency_ms / 1000).toFixed(1)}s
                      {planResult.total_tokens > 0
                        ? ` · ${planResult.total_tokens} tokens`
                        : ''}
                    </span>
                  </div>

                  <p
                    className="m-0 text-[length:var(--font-size-sm)] leading-relaxed"
                    style={{ color: 'var(--text-primary)' }}
                    data-selectable="true"
                  >
                    {planResult.stage_summary}
                  </p>

                  {planResult.stage_summary.trim().length > 0 && (
                    <label
                      className="inline-flex cursor-pointer items-center gap-2 pt-0.5 text-[length:var(--font-size-xs)]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <input
                        type="checkbox"
                        checked={syncStage}
                        onChange={(e) => setSyncStage(e.target.checked)}
                        className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent)]"
                      />
                      <span>采纳时同步将此摘要写入目标的「当前阶段」</span>
                    </label>
                  )}
                </div>
              )}

              {/* 勾删批量操作条 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[length:var(--font-size-xs)]">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    已选{' '}
                    <strong
                      className="font-[family-name:var(--font-mono)] font-semibold"
                      style={{ color: 'var(--accent)' }}
                    >
                      {selectedCount}
                    </strong>{' '}
                    / {draftTasks.length} 条微行动
                  </span>
                </div>

                <div className="flex items-center gap-2 text-[length:var(--font-size-xs)]">
                  <button
                    type="button"
                    onClick={() => toggleAllSelection(selectedCount < draftTasks.length)}
                    className="cursor-pointer px-2.5 py-1 font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color: 'var(--accent)',
                    }}
                  >
                    {selectedCount < draftTasks.length ? '全部勾选' : '全部取消'}
                  </button>
                  <button
                    type="button"
                    disabled={adopting}
                    onClick={() => {
                      setErrorMessage(null);
                      setStep('config');
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>调整条件重拆</span>
                  </button>
                </div>
              </div>

              {/* 勾删选择题清单（每条支持勾选/取消、修改标题、阶段、时长、计划日） */}
              <div className="flex flex-col gap-2.5">
                {draftTasks.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-start gap-3 p-3 transition-all"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: item.selected
                        ? 'var(--bg-surface)'
                        : 'var(--bg-surface-subtle)',
                      border: `1px solid ${item.selected ? 'var(--border-default)' : 'var(--border-subtle)'}`,
                      opacity: item.selected ? 1 : 0.58,
                    }}
                  >
                    {/* 勾选按钮 */}
                    <button
                      type="button"
                      disabled={adopting}
                      onClick={() =>
                        updateDraftItem(item.key, { selected: !item.selected })
                      }
                      aria-label={item.selected ? '取消勾选此项' : '勾选保留此项'}
                      aria-pressed={item.selected}
                      className="mt-1 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center transition-colors"
                      style={{
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: item.selected ? 'var(--accent)' : 'transparent',
                        border: `1.5px solid ${item.selected ? 'var(--accent)' : 'var(--border-strong)'}`,
                        color: 'var(--text-on-accent)',
                      }}
                    >
                      {item.selected && <Check className="h-3.5 w-3.5" strokeWidth={2.8} />}
                    </button>

                    {/* 右侧可编辑内容 */}
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <input
                        type="text"
                        maxLength={120}
                        disabled={adopting}
                        value={item.title}
                        onChange={(e) =>
                          updateDraftItem(item.key, { title: e.target.value })
                        }
                        aria-label="行动项标题"
                        className="w-full bg-transparent text-[length:var(--font-size-sm)] font-medium outline-none"
                        style={{
                          color: 'var(--text-primary)',
                          textDecoration: item.selected ? 'none' : 'line-through',
                        }}
                      />

                      <div className="flex flex-wrap items-center gap-2">
                        {/* 阶段标签 */}
                        <input
                          type="text"
                          maxLength={40}
                          disabled={adopting}
                          value={item.stage_label}
                          onChange={(e) =>
                            updateDraftItem(item.key, { stage_label: e.target.value })
                          }
                          placeholder="阶段标签（可选）"
                          aria-label="阶段标签"
                          className="w-[144px] px-2 py-1 text-[11.5px] outline-none"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'var(--bg-surface-subtle)',
                            border: '1px solid var(--border-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        />

                        {/* 预估分钟 */}
                        <label
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'var(--bg-surface-subtle)',
                            border: '1px solid var(--border-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <Clock className="h-3 w-3 shrink-0" strokeWidth={1.9} />
                          <input
                            type="number"
                            min={5}
                            max={240}
                            step={5}
                            disabled={adopting}
                            value={item.est_mins}
                            onChange={(e) =>
                              updateDraftItem(item.key, {
                                est_mins: Number(e.target.value) || 25,
                              })
                            }
                            aria-label="预计时长分钟数"
                            className="w-11 bg-transparent text-center font-[family-name:var(--font-mono)] text-[11.5px] font-medium outline-none"
                            style={{ color: 'var(--text-primary)' }}
                          />
                          <span>分钟</span>
                        </label>

                        {/* 计划日期（由 day_offset 自动换算为本地 YYYY-MM-DD） */}
                        <input
                          type="date"
                          disabled={adopting}
                          value={item.planned_date}
                          onChange={(e) =>
                            updateDraftItem(item.key, { planned_date: e.target.value })
                          }
                          aria-label="计划日期"
                          className="px-2 py-1 text-[11.5px] outline-none"
                          style={{
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'var(--bg-surface-subtle)',
                            border: '1px solid var(--border-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {errorMessage && (
                <div
                  role="alert"
                  className="flex items-start gap-2 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-bad-soft)',
                    border: '1px solid var(--status-bad-border)',
                    color: 'var(--status-bad)',
                  }}
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>{errorMessage}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{
            borderTop: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          {step === 'config' ? (
            <>
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                低消耗单次请求 · 只读生成草稿
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={generating}
                  onClick={onClose}
                  className="cursor-pointer px-4 py-2 text-[length:var(--font-size-sm)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  form="ai-plan-config-form"
                  disabled={generating || !goalTitle.trim()}
                  className="inline-flex cursor-pointer items-center gap-1.5 px-5 py-2 text-[length:var(--font-size-sm)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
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
                      <span>生成中…</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-4 w-4" strokeWidth={2} />
                      <span>生成行动建议</span>
                    </>
                  )}
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={adopting || generating}
                onClick={() => void handleGenerate()}
                className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-secondary)',
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
                <span>重新生成</span>
              </button>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={adopting}
                  onClick={onClose}
                  className="cursor-pointer px-4 py-2 text-[length:var(--font-size-sm)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  放弃草稿
                </button>
                <button
                  type="button"
                  disabled={adopting || selectedCount === 0}
                  onClick={() => void handleAdoptSelected()}
                  className="inline-flex cursor-pointer items-center gap-1.5 px-5 py-2 text-[length:var(--font-size-sm)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-on-accent)',
                    boxShadow: 'var(--shadow-xs)',
                  }}
                >
                  {adopting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2.2} />
                      <span>正在保存…</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                      <span>采纳选中项（{selectedCount} 条）</span>
                    </>
                  )}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
