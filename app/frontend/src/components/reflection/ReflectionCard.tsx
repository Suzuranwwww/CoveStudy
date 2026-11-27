/**
 * 认知卡与掌握度展示组件（ReflectionCard）。
 *
 * 职责：
 * 1. 优雅展示单条 `ReflectionOut`：四档掌握度柔和徽标（0=纯小结未检验 / 1=初识 / 2=基本掌握 / 3=扎实掌握，
 *    全部色值走 `themes.css` 设计令牌）、关联目标/任务小标签、核心认知卡质感正文、原始大白话心得，
 *    以及可折叠展开的「费曼拷打问答记录」（问题 / 我的回答 / AI 点评）；
 * 2. 支持行内交互（`editable` 默认开启）：
 *    - `mastery_level === 0` 时提供「补做 AI 费曼验收」内联入口，无缝复用 `FeynmanCheckPanel`；
 *    - 支持原位编辑大白话心得与温和内联确认删除（零弹窗打扰）；
 * 3. 面向后续「AI 伴学」页（T2.5a）提供 `showDate` / `compact` / `editable` 灵活配置，可直接跨页复用。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookMarked,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquareText,
  Pencil,
  Sparkles,
  Star,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { FeynmanCheckPanel } from '@/components/reflection/FeynmanCheckPanel';
import {
  extractReflectionHHMM,
  formatReflectionShortDate,
  getMasteryMeta,
  normalizeFeynmanQA,
  splitKnowledgeCardLines,
} from '@/components/reflection/reflectionUtils';
import type { ReflectionOut } from '@/types/api';
import '@/components/reflection/reflection.css';

export interface ReflectionCardProps {
  /** 要展示的学习小结与认知卡数据 */
  reflection: ReflectionOut;
  /** 是否显示日期小标（单日抽屉可省略，跨日认知库或 AI 伴学页建议开启） */
  showDate?: boolean;
  /** 是否采用紧凑内边距（适合抽屉或侧栏列表） */
  compact?: boolean;
  /** 是否允许编辑、删除与补做 AI 费曼验收（默认 true；只读预览场景可传 false） */
  editable?: boolean;
  /** 小结内容更新或补做费曼验收完成后的回调 */
  onUpdated?: (updated: ReflectionOut) => void;
  /** 删除成功后的回调 */
  onDeleted?: (deletedId: number) => void;
  /** 内联补做 AI 费曼验收请求中状态回调（用于父容器屏蔽 Esc） */
  onAiBusyChange?: (busy: boolean) => void;
}

const MAX_NOTE_LENGTH = 2000;

export function ReflectionCard({
  reflection,
  showDate = false,
  compact = false,
  editable = true,
  onUpdated,
  onDeleted,
  onAiBusyChange,
}: ReflectionCardProps) {
  const { showToast } = useApp();

  const [qaExpanded, setQaExpanded] = useState<boolean>(false);
  const [editing, setEditing] = useState<boolean>(false);
  const [draftNote, setDraftNote] = useState<string>(reflection.user_note);
  const [savingEdit, setSavingEdit] = useState<boolean>(false);

  const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);

  // 补做 AI 费曼验收内联展开态（评估完成展示第 3 步成就回执，直到用户主动点完成收起）
  const [verifying, setVerifying] = useState<boolean>(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  // 稳定化父级 AI 忙碌回调，兼容父组件在列表 map 中直接传内联函数且绝不误触发卸载清理
  const onAiBusyChangeRef = useRef(onAiBusyChange);
  onAiBusyChangeRef.current = onAiBusyChange;

  const handlePanelAiBusyChange = useCallback((busy: boolean) => {
    onAiBusyChangeRef.current?.(busy);
  }, []);

  // 当外部 reflection.user_note 更新且当前不在编辑态时同步草稿
  useEffect(() => {
    if (!editing) {
      setDraftNote(reflection.user_note);
    }
  }, [editing, reflection.user_note]);

  // 仅在组件真正卸载时清理父级 AI 忙碌状态
  useEffect(() => {
    return () => {
      onAiBusyChangeRef.current?.(false);
    };
  }, []);

  const masteryMeta = getMasteryMeta(reflection.mastery_level);
  const qaItems = normalizeFeynmanQA(reflection.ai_questions);
  const cardLines = splitKnowledgeCardLines(reflection.knowledge_card);
  const hasKnowledgeCard = cardLines.length > 0;
  const timeHHMM = extractReflectionHHMM(reflection.created_at);
  const shortDate = showDate ? formatReflectionShortDate(reflection.date) : '';
  const goalTitle = reflection.goal_title?.trim() ?? '';
  const taskTitle = reflection.task_title?.trim() ?? '';

  const handleSaveEdit = useCallback(async () => {
    const trimmed = draftNote.trim();
    if (!trimmed) {
      setInlineError('心得内容不能为空；如需移除这条记录，请使用删除按钮。');
      return;
    }
    if (trimmed === reflection.user_note.trim()) {
      setEditing(false);
      setInlineError(null);
      return;
    }

    setSavingEdit(true);
    setInlineError(null);
    try {
      const updated = await api.updateReflection(reflection.id, { user_note: trimmed });
      setEditing(false);
      onUpdated?.(updated);
      showToast('学习心得已更新', 'success');
    } catch (error) {
      setInlineError(getFriendlyErrorMessage(error, '保存修改失败，请稍后重试'));
    } finally {
      setSavingEdit(false);
    }
  }, [draftNote, onUpdated, reflection.id, reflection.user_note, showToast]);

  const handleConfirmDelete = useCallback(async () => {
    setDeleting(true);
    setInlineError(null);
    try {
      await api.deleteReflection(reflection.id);
      setConfirmingDelete(false);
      onDeleted?.(reflection.id);
      showToast('已删除这条学习小结', 'info');
    } catch (error) {
      setInlineError(getFriendlyErrorMessage(error, '删除小结失败，请稍后重试'));
    } finally {
      setDeleting(false);
    }
  }, [onDeleted, reflection.id, showToast]);

  return (
    <article
      className="flex flex-col gap-3 transition-colors"
      style={{
        borderRadius: 'var(--radius-md)',
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        boxShadow: 'var(--shadow-xs)',
        padding: compact ? '13px 14px' : '16px',
      }}
    >
      {/* 头部：掌握度柔和徽标 + 日期/时间 + 编辑/删除轻按钮 */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {/* 掌握度徽标 */}
          <span
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
            style={{
              backgroundColor: masteryMeta.softBgVar,
              border: `1px solid ${masteryMeta.borderVar}`,
              color: masteryMeta.colorVar,
            }}
            title={masteryMeta.description}
          >
            {masteryMeta.stars === 0 ? (
              <BookMarked className="h-3 w-3 shrink-0" strokeWidth={2} />
            ) : (
              <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                {[1, 2, 3].map((starIdx) => (
                  <Star
                    key={starIdx}
                    className="h-2.5 w-2.5"
                    strokeWidth={2}
                    style={{
                      fill: starIdx <= masteryMeta.stars ? 'currentColor' : 'transparent',
                      opacity: starIdx <= masteryMeta.stars ? 1 : 0.32,
                    }}
                  />
                ))}
              </span>
            )}
            <span>{masteryMeta.label}</span>
          </span>

          {shortDate && (
            <span
              className="rounded-full px-2 py-0.5 text-[10.5px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {shortDate}
            </span>
          )}

          {timeHHMM && (
            <span
              className="font-[family-name:var(--font-mono)] text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
            >
              {timeHHMM}
            </span>
          )}
        </div>

        {/* 右上角轻量操作按钮（编辑 / 删除） */}
        {editable && !verifying && !editing && !confirmingDelete && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setInlineError(null);
                setDraftNote(reflection.user_note);
                setEditing(true);
              }}
              aria-label="编辑学习心得"
              title="编辑心得"
              className="flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={1.9} />
            </button>
            <button
              type="button"
              onClick={() => {
                setInlineError(null);
                setConfirmingDelete(true);
              }}
              aria-label="删除这条小结"
              title="删除小结"
              className="flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--status-bad-soft)] hover:text-[var(--status-bad)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
            </button>
          </div>
        )}
      </div>

      {/* 关联目标与任务小标签 */}
      {(goalTitle || taskTitle) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {goalTitle && (
            <span
              className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
              title={`关联目标：${goalTitle}`}
            >
              <Target className="h-3 w-3 shrink-0" strokeWidth={2} />
              <span className="truncate">{goalTitle}</span>
            </span>
          )}

          {taskTitle && (
            <span
              className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
              title={`关联任务：${taskTitle}`}
            >
              <span className="truncate">{taskTitle}</span>
            </span>
          )}
        </div>
      )}

      {/* 安全删除轻确认条（零弹窗打扰） */}
      {confirmingDelete && (
        <div
          className="reflection-panel-enter flex flex-wrap items-center justify-between gap-2 px-3 py-2"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--status-bad-soft)',
            border: '1px solid var(--status-bad-border)',
          }}
        >
          <span
            className="text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            确定删除这条学习小结{hasKnowledgeCard ? '与认知卡' : ''}吗？
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setConfirmingDelete(false)}
              className="cursor-pointer px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-secondary)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px] font-semibold transition-all hover:brightness-105 disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--status-bad)',
                color: 'var(--text-on-accent)',
              }}
            >
              {deleting && <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />}
              <span>确认删除</span>
            </button>
          </div>
        </div>
      )}

      {/* 核心认知卡主体（突出温润卡片质感） */}
      {hasKnowledgeCard && !verifying && (
        <div
          className="knowledge-card-surface relative overflow-hidden px-3.5 py-3"
          style={{ borderRadius: 'var(--radius-sm)' }}
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-0 w-[3px]"
            style={{ backgroundColor: 'var(--warm-wood)' }}
          />
          <div className="mb-1.5 flex items-center gap-1.5">
            <Sparkles
              className="h-3.5 w-3.5"
              strokeWidth={2}
              style={{ color: 'var(--warm-wood)' }}
            />
            <span
              className="text-[11px] font-semibold"
              style={{ color: 'var(--warm-wood)' }}
            >
              核心认知卡
            </span>
          </div>
          <div
            className="flex flex-col gap-1 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{ color: 'var(--text-primary)' }}
          >
            {cardLines.map((line, idx) => (
              <p key={idx} className="m-0">
                {line}
              </p>
            ))}
          </div>
        </div>
      )}

      {/* 用户原始大白话心得（支持原位编辑） */}
      {!verifying && (
        editing ? (
          <div className="reflection-panel-enter flex flex-col gap-2">
            <textarea
              rows={3}
              maxLength={MAX_NOTE_LENGTH}
              disabled={savingEdit}
              value={draftNote}
              onChange={(e) => {
                setDraftNote(e.target.value);
                if (inlineError) setInlineError(null);
              }}
              className="reflection-textarea w-full resize-y px-3 py-2 text-[length:var(--font-size-xs)] leading-relaxed disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => {
                  setEditing(false);
                  setInlineError(null);
                  setDraftNote(reflection.user_note);
                }}
                className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  color: 'var(--text-secondary)',
                }}
              >
                <X className="h-3 w-3" strokeWidth={2} />
                <span>取消</span>
              </button>
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => void handleSaveEdit()}
                className="inline-flex cursor-pointer items-center gap-1 px-3 py-1 text-[11px] font-semibold transition-all hover:brightness-105 disabled:opacity-60"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                }}
              >
                {savingEdit ? (
                  <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                ) : (
                  <Check className="h-3 w-3" strokeWidth={2.2} />
                )}
                <span>保存修改</span>
              </button>
            </div>
          </div>
        ) : reflection.user_note.trim().length > 0 ? (
          <div
            className={hasKnowledgeCard ? 'px-3 py-2' : ''}
            style={
              hasKnowledgeCard
                ? {
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                  }
                : undefined
            }
          >
            {hasKnowledgeCard && (
              <div
                className="mb-1 text-[10.5px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                原始大白话心得
              </div>
            )}
            <p
              className="m-0 whitespace-pre-line text-[length:var(--font-size-xs)] leading-relaxed"
              style={{
                color: hasKnowledgeCard ? 'var(--text-secondary)' : 'var(--text-primary)',
              }}
            >
              {reflection.user_note}
            </p>
          </div>
        ) : null
      )}

      {/* 行内错误提示 */}
      {inlineError && (
        <div
          role="alert"
          className="flex items-start gap-2 px-3 py-2 text-[11px]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--status-bad-soft)',
            border: '1px solid var(--status-bad-border)',
            color: 'var(--text-primary)',
          }}
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            strokeWidth={2}
            style={{ color: 'var(--status-bad)' }}
          />
          <span>{inlineError}</span>
        </div>
      )}

      {/* 可折叠的费曼拷打问答记录 */}
      {qaItems.length > 0 && !verifying && (
        <div
          className="overflow-hidden"
          style={{
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface-subtle)',
          }}
        >
          <button
            type="button"
            onClick={() => setQaExpanded((prev) => !prev)}
            aria-expanded={qaExpanded}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex items-center gap-1.5">
              <MessageSquareText
                className="h-3.5 w-3.5"
                strokeWidth={1.9}
                style={{ color: 'var(--accent)' }}
              />
              <span>费曼拷打问答记录（{qaItems.length} 题）</span>
            </span>
            {qaExpanded ? (
              <ChevronUp className="h-3.5 w-3.5" strokeWidth={2} />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} />
            )}
          </button>

          {qaExpanded && (
            <div
              className="reflection-panel-enter flex flex-col gap-2.5 px-3 pb-3 pt-1"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              {qaItems.map((item, idx) => (
                <div
                  key={idx}
                  className="flex flex-col gap-1.5 p-2.5"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div
                    className="text-[11.5px] font-medium leading-snug"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <span
                      className="mr-1.5 inline-block rounded px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10px] font-semibold"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                    >
                      Q{idx + 1}
                    </span>
                    {item.question}
                  </div>
                  <div
                    className="text-[11px] leading-relaxed"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <span style={{ color: 'var(--text-muted)' }}>我的回答：</span>
                    {item.user_answer || '（未作答）'}
                  </div>
                  {item.feedback && (
                    <div
                      className="rounded px-2 py-1.5 text-[11px] leading-relaxed"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                        AI 点评：
                      </span>
                      {item.feedback}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 对纯小结（mastery_level === 0）提供「补做 AI 费曼验收」入口 */}
      {editable && reflection.mastery_level === 0 && !verifying && !editing && !confirmingDelete && (
        <div
          className="flex items-center justify-between gap-2 pt-1"
          style={{ borderTop: '1px dashed var(--border-subtle)' }}
        >
          <span
            className="text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            尚未做费曼自检
          </span>
          <button
            type="button"
            onClick={() => {
              setInlineError(null);
              setVerifying(true);
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
            <span>补做 AI 费曼验收</span>
          </button>
        </div>
      )}

      {/* 内联展开的补做 AI 费曼验收面板 */}
      {verifying && (
        <FeynmanCheckPanel
          variant="supplement"
          existingReflection={reflection}
          goalId={reflection.goal_id}
          taskId={reflection.task_id}
          goalTitle={goalTitle || undefined}
          taskTitle={taskTitle || undefined}
          autoStartProbe={Boolean(reflection.user_note.trim())}
          onBusyChange={handlePanelAiBusyChange}
          onSaved={(saved) => onUpdated?.(saved)}
          onEvaluated={(updated) => onUpdated?.(updated)}
          onCancel={() => setVerifying(false)}
        />
      )}
    </article>
  );
}
