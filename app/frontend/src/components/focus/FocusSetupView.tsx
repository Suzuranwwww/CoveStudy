/**
 * 沉浸专注工作台 —— 状态 1：纯净准备态（FocusSetupView）。
 *
 * 职责：
 * 1. 提供突出「先热身 15 分钟」零负担入口（注明到点不打断、平滑转正计时心流）；
 * 2. 提供 25 / 45 / 60 / 90 分钟快捷胶囊与 5~180 分钟自定义实时校验输入；
 * 3. 默认预选系统设置中的 `focus.default_mins`（兜底 25 分钟），支持 `Enter` 一键开启与 `Esc` 返回大厅。
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Flame,
  Loader2,
  Play,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import {
  clampFocusMinutes,
  isBuiltinPreset,
  MAX_CUSTOM_MINS,
  MIN_CUSTOM_MINS,
  STANDARD_PRESET_MINS,
  validateCustomMinutes,
  WARMUP_MINS,
} from '@/components/focus/focusUtils';

export interface FocusSetupViewProps {
  /** 来自系统设置的默认专注时长（通常为 `settings.focus.default_mins ?? 25`） */
  defaultMins: number;
  /** 是否正在请求后端开启会话 */
  submitting: boolean;
  /** 启动失败时的中文错误提示 */
  errorMessage: string | null;
  /** 确认启动专注回调 */
  onConfirmStart: (plannedMins: number) => void;
  /** 关闭准备态返回学习大厅 */
  onCancel: () => void;
}

export function FocusSetupView({
  defaultMins,
  submitting,
  errorMessage,
  onConfirmStart,
  onCancel,
}: FocusSetupViewProps) {
  const initialMins = clampFocusMinutes(defaultMins, 25);
  const initialUseCustom = !isBuiltinPreset(initialMins);

  const [useCustom, setUseCustom] = useState<boolean>(initialUseCustom);
  const [selectedPreset, setSelectedPreset] = useState<number>(
    initialUseCustom ? 25 : initialMins,
  );
  const [customInput, setCustomInput] = useState<string>(
    initialUseCustom ? String(initialMins) : '',
  );

  const customInputRef = useRef<HTMLInputElement | null>(null);
  const userTouchedRef = useRef<boolean>(false);

  // 若打开准备态瞬间系统设置仍在异步加载，加载完成后在用户未手动改选前自动同步默认预设时长
  useEffect(() => {
    if (userTouchedRef.current) return;
    const syncedMins = clampFocusMinutes(defaultMins, 25);
    if (isBuiltinPreset(syncedMins)) {
      setUseCustom(false);
      setSelectedPreset(syncedMins);
    } else {
      setUseCustom(true);
      setCustomInput(String(syncedMins));
    }
  }, [defaultMins]);

  const customValidation = validateCustomMinutes(customInput);
  const effectiveMins = useCustom ? customValidation.value : selectedPreset;
  const canSubmit = !submitting && effectiveMins !== null;

  // 键盘快捷键：Enter 启动专注，Esc 返回大厅
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;

      if (event.key === 'Escape') {
        if (!submitting) {
          event.preventDefault();
          onCancel();
        }
        return;
      }

      if (event.key === 'Enter') {
        // 允许在按钮上原生点击，其余区域（含自定义输入框）统一触发开始专注
        const target = event.target as HTMLElement | null;
        if (target instanceof HTMLButtonElement) {
          return;
        }
        if (canSubmit && effectiveMins !== null) {
          event.preventDefault();
          onConfirmStart(effectiveMins);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canSubmit, effectiveMins, onCancel, onConfirmStart, submitting]);

  const handleSelectPreset = (mins: number) => {
    userTouchedRef.current = true;
    setUseCustom(false);
    setSelectedPreset(mins);
  };

  const handleActivateCustom = () => {
    userTouchedRef.current = true;
    setUseCustom(true);
    if (!customInput.trim()) {
      setCustomInput(String(selectedPreset));
    }
    window.requestAnimationFrame(() => {
      customInputRef.current?.focus();
      customInputRef.current?.select();
    });
  };

  const handleCustomChange = (nextVal: string) => {
    userTouchedRef.current = true;
    setUseCustom(true);
    setCustomInput(nextVal);
  };

  const handleStartClick = () => {
    if (!canSubmit || effectiveMins === null) return;
    onConfirmStart(effectiveMins);
  };

  const isWarmupSelected = !useCustom && selectedPreset === WARMUP_MINS;

  return (
    <div className="focus-card-enter mx-auto flex w-full max-w-[540px] flex-col">
      <div
        className="flex flex-col p-6 sm:p-8"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--shadow-lg), var(--surface-highlight)',
        }}
      >
        {/* 顶部温和引导标题 */}
        <div className="mb-6 text-center">
          <span
            className="mb-2.5 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[length:var(--font-size-xs)] font-medium"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
            <span>沉浸专注准备</span>
          </span>

          <h2
            className="m-0 font-semibold tracking-tight"
            style={{
              fontSize: 'var(--font-size-hero)',
              color: 'var(--text-primary)',
            }}
          >
            选一段舒适的专注节奏
          </h2>

          <p
            className="mt-1.5 mb-0 text-[length:var(--font-size-sm)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            倒计时归零后不会弹窗打断，将温和转入心流正计时，陪你自然收尾。
          </p>
        </div>

        {/* 突出入口：先热身 15 分钟（零负担启动） */}
        <button
          type="button"
          disabled={submitting}
          onClick={() => handleSelectPreset(WARMUP_MINS)}
          className="focus-preset-pill group mb-4 flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
          style={{
            borderRadius: 'var(--radius-lg)',
            backgroundColor: isWarmupSelected
              ? 'var(--accent-soft)'
              : 'var(--warm-wood-soft)',
            border: isWarmupSelected
              ? '1.5px solid var(--accent)'
              : '1px solid var(--border-default)',
            boxShadow: isWarmupSelected ? '0 0 0 3px var(--accent-ring)' : 'var(--shadow-xs)',
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
              style={{
                backgroundColor: isWarmupSelected ? 'var(--accent)' : 'var(--bg-surface)',
                color: isWarmupSelected ? 'var(--text-on-accent)' : 'var(--warm-wood)',
                border: isWarmupSelected ? 'none' : '1px solid var(--border-subtle)',
              }}
            >
              <Flame className="h-4.5 w-4.5" strokeWidth={2} />
            </span>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="text-[15px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  先热身 15 分钟
                </span>
                <span
                  className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    color: isWarmupSelected ? 'var(--accent)' : 'var(--warm-wood)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  零负担开局
                </span>
              </div>
              <p
                className="mt-0.5 mb-0 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                到点不打断，平滑转正计时心流，最容易进入状态
              </p>
            </div>
          </div>

          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
            style={{
              backgroundColor: isWarmupSelected ? 'var(--accent)' : 'transparent',
              border: isWarmupSelected ? 'none' : '1.5px solid var(--border-strong)',
              color: 'var(--text-on-accent)',
            }}
            aria-hidden="true"
          >
            {isWarmupSelected && <Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
          </span>
        </button>

        {/* 常规快捷时长胶囊：25 / 45 / 60 / 90 分钟 */}
        <div className="mb-4">
          <div
            className="mb-2 text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-muted)' }}
          >
            常用专注时段
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {STANDARD_PRESET_MINS.map((mins) => {
              const active = !useCustom && selectedPreset === mins;
              return (
                <button
                  key={mins}
                  type="button"
                  disabled={submitting}
                  onClick={() => handleSelectPreset(mins)}
                  className="focus-preset-pill flex cursor-pointer flex-col items-center justify-center py-3 disabled:cursor-not-allowed disabled:opacity-60"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                    border: active
                      ? '1.5px solid var(--accent)'
                      : '1px solid var(--border-subtle)',
                    color: active ? 'var(--accent)' : 'var(--text-primary)',
                    boxShadow: active ? '0 0 0 3px var(--accent-ring)' : 'none',
                  }}
                >
                  <span className="focus-tabular-nums text-[18px] font-semibold leading-tight">
                    {mins}
                  </span>
                  <span
                    className="mt-0.5 text-[11px]"
                    style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                  >
                    分钟
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 自定义时长输入（5~180 分钟，实时中文校验） */}
        <div
          className="mb-6 p-3.5"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: useCustom ? 'var(--bg-surface-elevated)' : 'var(--bg-surface-subtle)',
            border: useCustom
              ? customValidation.valid
                ? '1.5px solid var(--accent)'
                : '1.5px solid var(--status-bad)'
              : '1px solid var(--border-subtle)',
            transition: 'border-color var(--duration-fast) var(--ease-out)',
          }}
        >
          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor="focus-custom-mins-input"
              onClick={handleActivateCustom}
              className="flex cursor-pointer items-center gap-2 text-[length:var(--font-size-sm)] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <SlidersHorizontal
                className="h-4 w-4 shrink-0"
                strokeWidth={1.9}
                style={{ color: useCustom ? 'var(--accent)' : 'var(--text-muted)' }}
              />
              <span>自定义时长</span>
            </label>

            <div className="flex items-center gap-2">
              <input
                ref={customInputRef}
                id="focus-custom-mins-input"
                type="text"
                inputMode="numeric"
                disabled={submitting}
                value={customInput}
                onFocus={handleActivateCustom}
                onChange={(e) => handleCustomChange(e.target.value)}
                placeholder={`${MIN_CUSTOM_MINS}~${MAX_CUSTOM_MINS}`}
                aria-invalid={useCustom && !customValidation.valid}
                className="focus-tabular-nums w-24 px-3 py-1.5 text-right text-[length:var(--font-size-base)] font-medium outline-none"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              />
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                分钟
              </span>
            </div>
          </div>

          <p
            className="mt-2 mb-0 text-[length:var(--font-size-xs)]"
            style={{
              color:
                useCustom && !customValidation.valid
                  ? 'var(--status-bad)'
                  : 'var(--text-muted)',
            }}
          >
            {useCustom && !customValidation.valid
              ? customValidation.error
              : `支持 ${MIN_CUSTOM_MINS} ~ ${MAX_CUSTOM_MINS} 分钟自由设定`}
          </p>
        </div>

        {/* 后端请求失败时的友好中文内联提示 */}
        {errorMessage && (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2.5 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--status-bad-soft)',
              border: '1px solid var(--status-bad-border)',
              color: 'var(--status-bad)',
            }}
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
            <span className="leading-relaxed">{errorMessage}</span>
          </div>
        )}

        {/* 主行动按钮 */}
        <button
          type="button"
          disabled={!canSubmit}
          onClick={handleStartClick}
          className="flex w-full cursor-pointer items-center justify-center gap-2.5 py-3.5 text-[15px] font-semibold transition-all duration-150 hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-sm)',
          }}
        >
          {submitting ? (
            <>
              <Loader2 className="h-4.5 w-4.5 animate-spin" strokeWidth={2.2} />
              <span>正在开启专注…</span>
            </>
          ) : (
            <>
              <Play className="h-4.5 w-4.5 fill-current" strokeWidth={2} />
              <span>
                开始专注{effectiveMins !== null ? `（${effectiveMins} 分钟）` : ''}
              </span>
            </>
          )}
        </button>

        {/* 底部键盘操作轻提示 */}
        <div
          className="mt-4 flex items-center justify-center gap-4 text-[length:var(--font-size-xs)]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span className="inline-flex items-center gap-1.5">
            <kbd
              className="focus-tabular-nums rounded px-1.5 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              Enter
            </kbd>
            <span>立即开始</span>
          </span>
          <span style={{ color: 'var(--border-strong)' }}>·</span>
          <span className="inline-flex items-center gap-1.5">
            <kbd
              className="focus-tabular-nums rounded px-1.5 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              Esc
            </kbd>
            <span>返回大厅</span>
          </span>
        </div>
      </div>
    </div>
  );
}
