/**
 * 设置中心「专注习惯」页签（FocusSettingsTab）。
 *
 * 职责：
 * 1. 配置每日专注目标（15~720 分钟），提供 60/90/120/180 分钟快捷胶囊、滑块与精确数值输入；
 * 2. 配置专注工作台默认推荐时长（5~180 分钟），提供 15/25/45/60/90 分钟快捷胶囊与自定义输入；
 * 3. 保存成功后立即同步 ThemeContext（`updateSettings`）与 AppContext（`refreshHomeSummary`），
 *    让首页目标进度条与 42 格学习月历专注圆环即时联动更新。
 */

import { useEffect, useState, type FormEvent } from 'react';
import {
  Check,
  Clock,
  Flame,
  Loader2,
  RotateCcw,
  Save,
  Target,
} from 'lucide-react';
import { getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';

const DAILY_GOAL_MIN = 15;
const DAILY_GOAL_MAX = 720;
const DAILY_GOAL_DEFAULT = 90;
const DAILY_GOAL_PRESETS = [60, 90, 120, 180] as const;

const FOCUS_DEFAULT_MIN = 5;
const FOCUS_DEFAULT_MAX = 180;
const FOCUS_DEFAULT_RECOMMENDED = 25;
const FOCUS_DEFAULT_PRESETS = [15, 25, 45, 60, 90] as const;

/** 将分钟数转为易读的中文小时/分钟说明。 */
function formatHoursHint(mins: number): string {
  if (mins < 60) {
    return `${mins} 分钟`;
  }
  const hours = Math.floor(mins / 60);
  const remainder = mins % 60;
  if (remainder === 0) {
    return `${hours} 小时`;
  }
  return `${hours} 小时 ${remainder} 分钟`;
}

/** 规范化数字输入并约束在合法整数范围内。 */
function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.round(value), min), max);
}

export function FocusSettingsTab() {
  const { settings, settingsSaving, updateSettings } = useTheme();
  const { homeSummary, refreshHomeSummary, showToast } = useApp();

  const savedGoal = settings?.focus.daily_goal_mins ?? DAILY_GOAL_DEFAULT;
  const savedDefaultMins = settings?.focus.default_mins ?? FOCUS_DEFAULT_RECOMMENDED;

  const [dailyGoalInput, setDailyGoalInput] = useState<string>(String(savedGoal));
  const [defaultMinsInput, setDefaultMinsInput] = useState<string>(String(savedDefaultMins));
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // 服务端配置刷新时同步表单初始值
  useEffect(() => {
    setDailyGoalInput(String(savedGoal));
    setDefaultMinsInput(String(savedDefaultMins));
    setFormError(null);
  }, [savedGoal, savedDefaultMins]);

  const parsedGoal = Number(dailyGoalInput);
  const parsedDefault = Number(defaultMinsInput);

  const previewGoal = clampInt(
    Number.isFinite(parsedGoal) && dailyGoalInput.trim() !== '' ? parsedGoal : savedGoal,
    DAILY_GOAL_MIN,
    DAILY_GOAL_MAX,
  );
  const previewDefault = clampInt(
    Number.isFinite(parsedDefault) && defaultMinsInput.trim() !== ''
      ? parsedDefault
      : savedDefaultMins,
    FOCUS_DEFAULT_MIN,
    FOCUS_DEFAULT_MAX,
  );

  const isDirty =
    dailyGoalInput.trim() !== String(savedGoal) ||
    defaultMinsInput.trim() !== String(savedDefaultMins);

  const todayMins = homeSummary?.today_focus_mins ?? 0;
  const previewPercent = Math.min(Math.round((todayMins / Math.max(previewGoal, 1)) * 100), 100);

  const persistFocusSettings = async (nextGoal: number, nextDefault: number, successText: string) => {
    setSubmitting(true);
    setFormError(null);
    try {
      await updateSettings({
        focus: {
          daily_goal_mins: nextGoal,
          default_mins: nextDefault,
        },
      });
      await refreshHomeSummary();
      showToast(successText, 'success');
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '专注习惯保存失败，请稍后重试');
      setFormError(msg);
      showToast(msg, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();

    const goalTrimmed = dailyGoalInput.trim();
    const defaultTrimmed = defaultMinsInput.trim();
    const goalNum = Number(goalTrimmed);
    const defaultNum = Number(defaultTrimmed);

    if (
      !goalTrimmed ||
      !Number.isInteger(goalNum) ||
      goalNum < DAILY_GOAL_MIN ||
      goalNum > DAILY_GOAL_MAX
    ) {
      setFormError(`每日专注目标需为 ${DAILY_GOAL_MIN} 至 ${DAILY_GOAL_MAX} 之间的整数分钟。`);
      return;
    }

    if (
      !defaultTrimmed ||
      !Number.isInteger(defaultNum) ||
      defaultNum < FOCUS_DEFAULT_MIN ||
      defaultNum > FOCUS_DEFAULT_MAX
    ) {
      setFormError(`专注台默认时长需为 ${FOCUS_DEFAULT_MIN} 至 ${FOCUS_DEFAULT_MAX} 之间的整数分钟。`);
      return;
    }

    void persistFocusSettings(goalNum, defaultNum, '专注习惯已保存，首页与月历进度已同步更新');
  };

  const handleResetDefaults = () => {
    setDailyGoalInput(String(DAILY_GOAL_DEFAULT));
    setDefaultMinsInput(String(FOCUS_DEFAULT_RECOMMENDED));
    setFormError(null);
    void persistFocusSettings(
      DAILY_GOAL_DEFAULT,
      FOCUS_DEFAULT_RECOMMENDED,
      '已恢复推荐专注习惯（每日 90 分钟 · 默认单段 25 分钟）',
    );
  };

  const busy = submitting || settingsSaving;

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {/* 区块 1：每日专注目标 */}
      <section aria-labelledby="focus-daily-goal-heading">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3
              id="focus-daily-goal-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Target className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>每日专注目标</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              同步作为首页进度条与 42 格月历专注圆环的满环基准（范围 {DAILY_GOAL_MIN} ~{' '}
              {DAILY_GOAL_MAX} 分钟）。
            </p>
          </div>

          <span
            className="rounded-full px-2.5 py-1 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
              border: '1px solid var(--accent-border)',
            }}
          >
            {previewGoal} 分钟 · {formatHoursHint(previewGoal)}
          </span>
        </div>

        {/* 快捷胶囊 */}
        <div className="flex flex-wrap items-center gap-2">
          {DAILY_GOAL_PRESETS.map((mins) => {
            const active = previewGoal === mins && dailyGoalInput.trim() === String(mins);
            return (
              <button
                key={mins}
                type="button"
                disabled={busy}
                onClick={() => {
                  setDailyGoalInput(String(mins));
                  if (formError) setFormError(null);
                }}
                aria-pressed={active}
                className="flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-all duration-150 disabled:opacity-55"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: active ? 'var(--accent)' : 'var(--bg-surface-subtle)',
                  color: active ? 'var(--text-on-accent)' : 'var(--text-primary)',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--border-subtle)'}`,
                }}
              >
                {active && <Check className="h-3 w-3" strokeWidth={2.5} />}
                <span>{mins} 分钟</span>
              </button>
            );
          })}
        </div>

        {/* 滑块 + 精确数字输入 */}
        <div
          className="mt-3.5 flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div className="flex flex-1 flex-col gap-1.5">
            <input
              type="range"
              aria-label="每日专注目标滑块"
              min={DAILY_GOAL_MIN}
              max={DAILY_GOAL_MAX}
              step={5}
              value={previewGoal}
              disabled={busy}
              onChange={(e) => {
                setDailyGoalInput(e.target.value);
                if (formError) setFormError(null);
              }}
              className="w-full cursor-pointer"
              style={{ accentColor: 'var(--accent)' }}
            />
            <div className="flex items-center justify-between font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
              <span>{DAILY_GOAL_MIN}m</span>
              <span>180m</span>
              <span>360m</span>
              <span>{DAILY_GOAL_MAX}m</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <input
              type="number"
              aria-label="每日专注目标分钟数"
              min={DAILY_GOAL_MIN}
              max={DAILY_GOAL_MAX}
              step={1}
              value={dailyGoalInput}
              disabled={busy}
              onChange={(e) => {
                setDailyGoalInput(e.target.value);
                if (formError) setFormError(null);
              }}
              className="h-9 w-24 px-2.5 text-center font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-medium outline-none"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-primary)',
              }}
            />
            <span className="text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              分钟 / 天
            </span>
          </div>
        </div>
      </section>

      {/* 区块 2：专注台默认时长 */}
      <section
        aria-labelledby="focus-default-mins-heading"
        className="pt-5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3
              id="focus-default-mins-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Clock className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>专注台默认时长</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              作为专注工作台准备态的默认推荐时长（大厅热身按钮始终保持 15 分钟，范围{' '}
              {FOCUS_DEFAULT_MIN} ~ {FOCUS_DEFAULT_MAX} 分钟）。
            </p>
          </div>

          <span
            className="rounded-full px-2.5 py-1 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold"
            style={{
              backgroundColor: 'var(--warm-wood-soft)',
              color: 'var(--warm-wood)',
            }}
          >
            默认 {previewDefault} 分钟
          </span>
        </div>

        {/* 快捷胶囊 */}
        <div className="flex flex-wrap items-center gap-2">
          {FOCUS_DEFAULT_PRESETS.map((mins) => {
            const active = previewDefault === mins && defaultMinsInput.trim() === String(mins);
            return (
              <button
                key={mins}
                type="button"
                disabled={busy}
                onClick={() => {
                  setDefaultMinsInput(String(mins));
                  if (formError) setFormError(null);
                }}
                aria-pressed={active}
                className="flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-all duration-150 disabled:opacity-55"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: active ? 'var(--accent)' : 'var(--bg-surface-subtle)',
                  color: active ? 'var(--text-on-accent)' : 'var(--text-primary)',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--border-subtle)'}`,
                }}
              >
                {active && <Check className="h-3 w-3" strokeWidth={2.5} />}
                <span>{mins} 分钟</span>
              </button>
            );
          })}
        </div>

        {/* 滑块 + 精确数字输入 */}
        <div
          className="mt-3.5 flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
          }}
        >
          <div className="flex flex-1 flex-col gap-1.5">
            <input
              type="range"
              aria-label="专注台默认时长滑块"
              min={FOCUS_DEFAULT_MIN}
              max={FOCUS_DEFAULT_MAX}
              step={5}
              value={previewDefault}
              disabled={busy}
              onChange={(e) => {
                setDefaultMinsInput(e.target.value);
                if (formError) setFormError(null);
              }}
              className="w-full cursor-pointer"
              style={{ accentColor: 'var(--accent)' }}
            />
            <div className="flex items-center justify-between font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
              <span>{FOCUS_DEFAULT_MIN}m</span>
              <span>45m</span>
              <span>90m</span>
              <span>{FOCUS_DEFAULT_MAX}m</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <input
              type="number"
              aria-label="专注台默认时长分钟数"
              min={FOCUS_DEFAULT_MIN}
              max={FOCUS_DEFAULT_MAX}
              step={1}
              value={defaultMinsInput}
              disabled={busy}
              onChange={(e) => {
                setDefaultMinsInput(e.target.value);
                if (formError) setFormError(null);
              }}
              className="h-9 w-24 px-2.5 text-center font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-medium outline-none"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-primary)',
              }}
            />
            <span className="text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              分钟 / 段
            </span>
          </div>
        </div>
      </section>

      {/* 区块 3：今日目标实时联动预览 */}
      <section
        className="p-4"
        style={{
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[length:var(--font-size-xs)] font-semibold text-[var(--text-primary)]">
            <Flame className="h-3.5 w-3.5 text-[var(--warm-wood)]" strokeWidth={2} />
            <span>今日达成率实时预览</span>
          </div>
          <span className="font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
            今日已专注 {todayMins} / {previewGoal} 分钟（{previewPercent}%）
          </span>
        </div>

        <div
          className="mt-2.5 h-2 w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--border-subtle)' }}
        >
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${previewPercent}%`,
              backgroundColor:
                previewPercent >= 100 ? 'var(--status-on)' : 'var(--accent)',
            }}
          />
        </div>
      </section>

      {formError && (
        <p
          role="alert"
          className="m-0 text-[length:var(--font-size-xs)]"
          style={{ color: 'var(--status-bad)' }}
        >
          {formError}
        </p>
      )}

      {/* 底部操作栏 */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 pt-4"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <button
          type="button"
          disabled={
            busy ||
            (savedGoal === DAILY_GOAL_DEFAULT &&
              savedDefaultMins === FOCUS_DEFAULT_RECOMMENDED &&
              !isDirty)
          }
          onClick={handleResetDefaults}
          className="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-45"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-sm)',
            color: 'var(--text-secondary)',
          }}
        >
          <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
          <span>恢复默认（90 / 25 分钟）</span>
        </button>

        <div className="flex items-center gap-3">
          {isDirty && (
            <span className="text-[length:var(--font-size-xs)] text-[var(--warm-wood)]">
              有未保存的更改
            </span>
          )}
          <button
            type="submit"
            disabled={busy || !isDirty}
            className="flex cursor-pointer items-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
            ) : (
              <Save className="h-3.5 w-3.5" strokeWidth={2} />
            )}
            <span>{busy ? '正在保存…' : '保存专注习惯'}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
