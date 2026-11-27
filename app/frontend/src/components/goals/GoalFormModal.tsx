/**
 * 新建 / 编辑学习目标极简弹窗（GoalFormModal）。
 *
 * 职责：
 * 1. 遵循「10 秒无摩擦创建」原则：仅需填写 1 句目标名称即可回车落盘，色标、截止日期、
 *    当前阶段与补充说明均可选填；
 * 2. 编辑态支持清空截止日期（向后端传空串 `""`）与平滑同步目标色标（实时联动月历里程碑细条）；
 * 3. 支持 Esc 与遮罩点击关闭，全量色值由 `themes.css` 设计令牌驱动。
 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Calendar, Check, Loader2, Target, X } from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { GOAL_COLOR_PRESETS } from '@/components/goals/goalUtils';
import { DEFAULT_GOAL_COLOR, type GoalOut } from '@/types/api';

export interface GoalFormModalProps {
  /** 弹窗是否打开 */
  open: boolean;
  /** 传入 goal 表示编辑态；为 null 表示新建态 */
  editingGoal: GoalOut | null;
  /** 关闭回调 */
  onClose: () => void;
  /** 保存成功回调，返回后端最新目标实体 */
  onSaved: (goal: GoalOut, isEdit: boolean) => void;
}

export function GoalFormModal({
  open,
  editingGoal,
  onClose,
  onSaved,
}: GoalFormModalProps) {
  const isEdit = editingGoal !== null;

  const [title, setTitle] = useState<string>('');
  const [color, setColor] = useState<string>(DEFAULT_GOAL_COLOR);
  const [targetDate, setTargetDate] = useState<string>('');
  const [currentStage, setCurrentStage] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);

  // 打开弹窗时初始化表单并聚焦名称输入
  useEffect(() => {
    if (!open) return;
    if (editingGoal) {
      setTitle(editingGoal.title);
      setColor(editingGoal.color || DEFAULT_GOAL_COLOR);
      setTargetDate(editingGoal.target_date ?? '');
      setCurrentStage(editingGoal.current_stage ?? '');
      setDescription(editingGoal.description ?? '');
    } else {
      setTitle('');
      setColor(DEFAULT_GOAL_COLOR);
      setTargetDate('');
      setCurrentStage('');
      setDescription('');
    }
    setError(null);
    setSubmitting(false);

    const timer = window.setTimeout(() => {
      titleInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, editingGoal]);

  // Esc 快捷关闭
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('请先写一句清晰的学习目标名称');
      titleInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      let saved: GoalOut;
      if (isEdit && editingGoal) {
        saved = await api.updateGoal(editingGoal.id, {
          title: trimmedTitle,
          description: description.trim(),
          color,
          // 编辑时若用户清空日期，显式传空串以通知后端清空 target_date
          target_date: targetDate.trim(),
          current_stage: currentStage.trim(),
        });
      } else {
        saved = await api.createGoal({
          title: trimmedTitle,
          description: description.trim(),
          color,
          target_date: targetDate.trim() || null,
          current_stage: currentStage.trim(),
        });
      }
      onSaved(saved, isEdit);
      onClose();
    } catch (err) {
      setError(getFriendlyErrorMessage(err, '保存学习目标失败，请稍后重试'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="goal-form-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{
        backgroundColor: 'var(--bg-overlay)',
        backdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        className="w-full max-w-[492px] overflow-hidden"
        style={{
          borderRadius: 'var(--radius-xl)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
          color: 'var(--text-primary)',
        }}
      >
        {/* 弹窗头部 */}
        <div
          className="flex items-center justify-between gap-3 px-6 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <Target className="h-4.5 w-4.5" strokeWidth={2} />
            </span>
            <div>
              <h2
                id="goal-form-modal-title"
                className="m-0 text-[15.5px] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {isEdit ? '编辑学习目标' : '新建学习目标'}
              </h2>
              <p
                className="mt-0.5 mb-0 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                {isEdit
                  ? '修改目标信息后将实时同步首页与月历里程碑'
                  : '只需填写 1 句目标名称即可快速创建，其余项随时补充'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="flex h-8 w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        {/* 表单主体 */}
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4 px-6 py-5">
          {/* 1. 目标名称（唯一必填项） */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="goal-title-input"
              className="flex items-center justify-between text-[length:var(--font-size-sm)] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>
                目标名称 <span style={{ color: 'var(--accent)' }}>*</span>
              </span>
              <span
                className="font-[family-name:var(--font-mono)] text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {title.trim().length}/80
              </span>
            </label>
            <input
              ref={titleInputRef}
              id="goal-title-input"
              type="text"
              maxLength={80}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如：完成机器学习基础与实战小项目"
              className="w-full px-3.5 py-2.5 text-[length:var(--font-size-base)] outline-none transition-colors"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* 2. 目标色标 + 截止日期（双列轻排） */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span
                className="text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                色标圆点（同步月历色条）
              </span>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {GOAL_COLOR_PRESETS.map((swatch) => {
                  const normalized = swatch.hex.toLowerCase();
                  const selected = color.toLowerCase() === normalized;
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      onClick={() => setColor(normalized)}
                      title={swatch.name}
                      aria-label={`选择目标色标：${swatch.name}`}
                      aria-pressed={selected}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-105"
                      style={{
                        backgroundColor: swatch.hex,
                        boxShadow: selected
                          ? '0 0 0 2px var(--bg-surface-elevated), 0 0 0 4px var(--accent)'
                          : 'var(--shadow-xs)',
                      }}
                    >
                      {selected && (
                        <Check
                          className="h-3.5 w-3.5"
                          strokeWidth={2.8}
                          style={{ color: 'var(--text-on-accent)' }}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="goal-target-date-input"
                  className="inline-flex items-center gap-1 text-[length:var(--font-size-xs)] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Calendar className="h-3.5 w-3.5" strokeWidth={1.8} />
                  <span>期望截止日（可选）</span>
                </label>
                {targetDate && (
                  <button
                    type="button"
                    onClick={() => setTargetDate('')}
                    className="cursor-pointer text-[11px] font-medium transition-opacity hover:opacity-75"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    清空
                  </button>
                )}
              </div>
              <input
                id="goal-target-date-input"
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                className="w-full px-3 py-2 text-[length:var(--font-size-sm)] outline-none"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          </div>

          {/* 3. 当前阶段（可选） */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="goal-stage-input"
              className="text-[length:var(--font-size-xs)] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              当前阶段（可选）
            </label>
            <input
              id="goal-stage-input"
              type="text"
              maxLength={80}
              value={currentStage}
              onChange={(e) => setCurrentStage(e.target.value)}
              placeholder="例如：第 1 阶段 · 基础夯实"
              className="w-full px-3 py-2 text-[length:var(--font-size-sm)] outline-none"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* 4. 补充说明（可选） */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="goal-desc-input"
              className="text-[length:var(--font-size-xs)] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              补充说明（可选，AI 拆解计划时将自动带入参考）
            </label>
            <textarea
              id="goal-desc-input"
              rows={2}
              maxLength={400}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简要写下学习范围、核心教材或想产出的成果，留空也没关系"
              className="w-full resize-none px-3 py-2 text-[length:var(--font-size-sm)] leading-relaxed outline-none"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                color: 'var(--status-bad)',
              }}
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>{error}</span>
            </div>
          )}

          {/* 底部按钮行 */}
          <div
            className="mt-1 flex items-center justify-end gap-2.5 pt-3"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            <button
              type="button"
              disabled={submitting}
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
              disabled={submitting || !title.trim()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-5 py-2 text-[length:var(--font-size-sm)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />}
              <span>{isEdit ? '保存修改' : '创建目标'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
