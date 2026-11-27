/**
 * 可复用两步式「收工 10 秒小结 + AI 费曼验收 + 认知卡诞生」面板（FeynmanCheckPanel）。
 *
 * 适用场景：
 * 1. `variant="summary"`：专注收工回执态（FocusSummaryView）底部，记录 10 秒大白话心得并按需触发费曼拷打；
 * 2. `variant="drawer"`：日历学习时光机抽屉（DayDetailDrawer）顶部内联补记某一天的小结与认知卡；
 * 3. `variant="supplement"`：对 `mastery_level === 0` 的离线纯小结一键补做 AI 费曼验收（直接复用既有 `reflection.id`）。
 *
 * 核心设计保障：
 * - 离线优先：点击「仅保存小结」100% 离线落盘；点击「保存并 AI 费曼抽查」先确保落盘拿 ID，再发起出题，
 *   即使未配置模型（HTTP 400）或网络波动，用户写下的心得绝不丢失且重试时不产生重复记录；
 * - 健康灯联动：每次调用 `api.aiFeynmanProbe` / `api.aiFeynmanEvaluate` 后，无论成败立即执行 `void refreshLlmHealth()`；
 * - 防误触联动：AI 请求期间通过 `onBusyChange(true)` 通知父容器屏蔽 Esc 快捷关闭，防止误关丢失作答内容。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Award,
  BookmarkCheck,
  Brain,
  CheckCircle2,
  Lightbulb,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  formatLatencyHint,
  getMasteryMeta,
  splitKnowledgeCardLines,
} from '@/components/reflection/reflectionUtils';
import type {
  AiFeynmanEvaluateOut,
  AiFeynmanProbeOut,
  AiFeynmanQAPairIn,
  FeynmanQAItem,
  ReflectionOut,
} from '@/types/api';
import '@/components/reflection/reflection.css';

export type FeynmanPanelVariant = 'summary' | 'drawer' | 'supplement';

export interface FeynmanCheckPanelProps {
  /** 渲染场景形态 */
  variant?: FeynmanPanelVariant;
  /** 若对已有纯小结补做 AI 费曼验收，传入原记录（直接复用其 id） */
  existingReflection?: ReflectionOut | null;
  /** 关联专注会话 ID（专注收工态传入 `result.id`） */
  sessionId?: number | null;
  /** 关联学习目标 ID（可选） */
  goalId?: number | null;
  /** 关联行动任务 ID（可选；传入后后端会自动推导对应 `goal_id`） */
  taskId?: number | null;
  /** 归属日期（`YYYY-MM-DD`；日历抽屉补记时必传以绑定对应日期） */
  dateStr?: string | null;
  /** 可选关联任务名称（仅用于轻量上下文提示） */
  taskTitle?: string;
  /** 可选关联目标名称（仅用于轻量上下文提示） */
  goalTitle?: string;
  /** 补做验收展开时，若已有非空心得则自动立即发起费曼出题 */
  autoStartProbe?: boolean;
  /** 可选取消/收起回调（抽屉补记或卡片补验态展示收起入口） */
  onCancel?: () => void;
  /** 小结落盘保存（含更新）成功回调 */
  onSaved?: (reflection: ReflectionOut) => void;
  /** 费曼评估并生成认知卡完成回调（后端已自动回写数据库） */
  onEvaluated?: (reflection: ReflectionOut, evaluation: AiFeynmanEvaluateOut) => void;
  /** 任意落盘或评估完成后通知父容器刷新月历/抽屉/汇总 */
  onDataChanged?: () => void;
  /** AI 请求进行中状态变化回调（供父级在请求中屏蔽 Esc 快捷退出） */
  onBusyChange?: (busy: boolean) => void;
}

type PanelStep = 'note' | 'saved-offline' | 'probe' | 'result';

const MAX_NOTE_LENGTH = 2000;
const MAX_ANSWER_LENGTH = 1000;

export function FeynmanCheckPanel({
  variant = 'summary',
  existingReflection = null,
  sessionId = null,
  goalId = null,
  taskId = null,
  dateStr = null,
  taskTitle,
  goalTitle,
  autoStartProbe = false,
  onCancel,
  onSaved,
  onEvaluated,
  onDataChanged,
  onBusyChange,
}: FeynmanCheckPanelProps) {
  const { openSettings, refreshLlmHealth, showToast } = useApp();

  const [step, setStep] = useState<PanelStep>('note');
  const [userNote, setUserNote] = useState<string>(existingReflection?.user_note ?? '');
  const [savedReflection, setSavedReflection] = useState<ReflectionOut | null>(
    existingReflection ?? null,
  );

  // 请求态
  const [savingNote, setSavingNote] = useState<boolean>(false);
  const [probing, setProbing] = useState<boolean>(false);
  const [evaluating, setEvaluating] = useState<boolean>(false);

  // 温和提示与错误态
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [unconfiguredNotice, setUnconfiguredNotice] = useState<string | null>(null);

  // 步骤 2（AI 拷打出题）与步骤 3（认知卡诞生）状态
  const [probeResult, setProbeResult] = useState<AiFeynmanProbeOut | null>(null);
  const [answers, setAnswers] = useState<string[]>([]);
  const [evalResult, setEvalResult] = useState<AiFeynmanEvaluateOut | null>(null);
  const [finalQaItems, setFinalQaItems] = useState<FeynmanQAItem[]>([]);

  // 防重复并发、卸载保护与回调稳定化（兼容父组件传入内联箭头函数）
  const mountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<boolean>(false);
  const autoProbedRef = useRef<boolean>(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 将 AI 请求忙碌状态实时通知父容器，防止按 Esc 误关丢失作答
  const aiBusy = probing || evaluating;
  useEffect(() => {
    onBusyChangeRef.current?.(aiBusy);
  }, [aiBusy]);

  useEffect(() => {
    return () => {
      onBusyChangeRef.current?.(false);
    };
  }, []);

  const effectiveGoalId = savedReflection?.goal_id ?? existingReflection?.goal_id ?? goalId;
  const effectiveTaskId = savedReflection?.task_id ?? existingReflection?.task_id ?? taskId;
  const trimmedNote = userNote.trim();
  const isCompact = variant !== 'summary';

  /**
   * 确保当前心得已安全持久化到 SQLite，拿到稳定的 `ReflectionOut`（含 `id`）。
   * 若本轮已保存过且文本未改动则直接复用，若改动则执行 `updateReflection`，杜绝重复建单。
   */
  const ensureReflectionPersisted = useCallback(
    async (noteText: string): Promise<ReflectionOut> => {
      if (savedReflection) {
        if (savedReflection.user_note.trim() === noteText) {
          return savedReflection;
        }
        const updated = await api.updateReflection(savedReflection.id, {
          user_note: noteText,
        });
        if (mountedRef.current) {
          setSavedReflection(updated);
        }
        onSaved?.(updated);
        onDataChanged?.();
        return updated;
      }

      const created = await api.createReflection({
        session_id: sessionId ?? undefined,
        goal_id: goalId ?? undefined,
        task_id: taskId ?? undefined,
        date: dateStr ?? undefined,
        user_note: noteText,
      });
      if (mountedRef.current) {
        setSavedReflection(created);
      }
      onSaved?.(created);
      onDataChanged?.();
      return created;
    },
    [dateStr, goalId, onDataChanged, onSaved, savedReflection, sessionId, taskId],
  );

  /** 步骤 1 次按钮：仅离线保存小结（100% 离线可用，不触发大模型）。 */
  const handleSaveOfflineOnly = useCallback(async () => {
    if (inFlightRef.current) return;
    if (!trimmedNote) {
      setErrorMessage('请先用 1~2 句大白话写下一点心得或疑问，再点击保存。');
      return;
    }

    inFlightRef.current = true;
    setSavingNote(true);
    setErrorMessage(null);
    setUnconfiguredNotice(null);

    try {
      await ensureReflectionPersisted(trimmedNote);
      if (!mountedRef.current) return;
      setStep('saved-offline');
      showToast('学习小结已离线保存', 'success');
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(
        getFriendlyErrorMessage(error, '保存学习小结失败，请确认本地服务已运行后重试'),
      );
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setSavingNote(false);
      }
    }
  }, [ensureReflectionPersisted, showToast, trimmedNote]);

  /**
   * 步骤 1 主按钮（及离线补验入口）：
   * 先落盘保证心得绝对不丢，随后调 `POST /api/ai/feynman/probe`，
   * 请求结束后无论成败立即刷新左下角四态健康灯。
   */
  const handleSaveAndProbe = useCallback(
    async (overrideNote?: string) => {
      if (inFlightRef.current) return;
      const noteText = (overrideNote ?? userNote).trim();
      if (!noteText) {
        setErrorMessage('先写 1~2 句大白话心得，AI 才能针对你的理解出精准费曼题。');
        return;
      }

      inFlightRef.current = true;
      setProbing(true);
      setErrorMessage(null);
      setUnconfiguredNotice(null);

      let persisted: ReflectionOut;
      try {
        persisted = await ensureReflectionPersisted(noteText);
      } catch (error) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setProbing(false);
          setErrorMessage(
            getFriendlyErrorMessage(error, '保存学习小结失败，请确认本地服务运行后重试'),
          );
        }
        return;
      }

      try {
        const probe = await api.aiFeynmanProbe({
          user_note: noteText,
          reflection_id: persisted.id,
          goal_id: persisted.goal_id ?? effectiveGoalId ?? undefined,
          task_id: persisted.task_id ?? effectiveTaskId ?? undefined,
        });
        if (!mountedRef.current) return;
        setProbeResult(probe);
        setAnswers(probe.questions.map(() => ''));
        setStep('probe');
      } catch (error) {
        if (!mountedRef.current) return;
        if (error instanceof ApiError && error.status === 400) {
          setUnconfiguredNotice(error.detail);
          setStep('note');
        } else {
          setErrorMessage(
            getFriendlyErrorMessage(error, 'AI 费曼出题暂时未能完成，请稍后重试'),
          );
          setStep('note');
        }
      } finally {
        // 无论成败立即刷新左下角大模型健康灯
        void refreshLlmHealth();
        inFlightRef.current = false;
        if (mountedRef.current) {
          setProbing(false);
        }
      }
    },
    [
      effectiveGoalId,
      effectiveTaskId,
      ensureReflectionPersisted,
      refreshLlmHealth,
      userNote,
    ],
  );

  // 补做 AI 费曼验收模式：若已有非空心得，展开时自动直接发起出题，减少多余点击
  useEffect(() => {
    if (!autoStartProbe || autoProbedRef.current) return;
    const initialNote = existingReflection?.user_note?.trim() ?? '';
    if (!initialNote) return;
    autoProbedRef.current = true;
    void handleSaveAndProbe(initialNote);
  }, [autoStartProbe, existingReflection?.user_note, handleSaveAndProbe]);

  /**
   * 步骤 2 主按钮：提交用户回答并提炼核心认知卡。
   * 后端收到 `reflection_id` 后自动将 `mastery_level`、`knowledge_card`、`ai_questions` 回写 SQLite，
   * 完成后立即刷新健康灯并通知父容器刷新日历与抽屉。
   */
  const handleSubmitEvaluation = useCallback(async () => {
    if (inFlightRef.current || !probeResult) return;
    const noteText = trimmedNote || savedReflection?.user_note?.trim() || '';
    if (!noteText) {
      setErrorMessage('学习心得不能为空，请返回补充后重试。');
      return;
    }

    inFlightRef.current = true;
    setEvaluating(true);
    setErrorMessage(null);
    setUnconfiguredNotice(null);

    const qaPairs: AiFeynmanQAPairIn[] = probeResult.questions.map((question, idx) => ({
      question,
      user_answer: (answers[idx] ?? '').trim(),
    }));

    try {
      const targetReflection = savedReflection ?? (await ensureReflectionPersisted(noteText));
      const evaluation = await api.aiFeynmanEvaluate({
        user_note: noteText,
        qa_pairs: qaPairs,
        reflection_id: targetReflection.id,
        goal_id: targetReflection.goal_id ?? effectiveGoalId ?? undefined,
      });

      if (!mountedRef.current) return;

      const mergedQaItems: FeynmanQAItem[] = qaPairs.map((pair, idx) => ({
        question: pair.question,
        user_answer: pair.user_answer ?? '',
        feedback: evaluation.feedback_list[idx] ?? '',
      }));

      const updatedReflection: ReflectionOut = {
        ...targetReflection,
        user_note: noteText,
        mastery_level: evaluation.mastery_level,
        knowledge_card: evaluation.knowledge_card,
        ai_questions: mergedQaItems,
        updated_at: new Date().toISOString(),
      };

      setSavedReflection(updatedReflection);
      setEvalResult(evaluation);
      setFinalQaItems(mergedQaItems);
      setStep('result');

      onEvaluated?.(updatedReflection, evaluation);
      onDataChanged?.();
      showToast('核心认知卡已生成并归档', 'success');
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 400) {
        setUnconfiguredNotice(error.detail);
      } else {
        setErrorMessage(
          getFriendlyErrorMessage(error, 'AI 评估与提炼认知卡失败，你的回答仍保留，可点击重试'),
        );
      }
    } finally {
      // 无论成败立即刷新左下角大模型健康灯
      void refreshLlmHealth();
      inFlightRef.current = false;
      if (mountedRef.current) {
        setEvaluating(false);
      }
    }
  }, [
    answers,
    effectiveGoalId,
    ensureReflectionPersisted,
    onDataChanged,
    onEvaluated,
    probeResult,
    refreshLlmHealth,
    savedReflection,
    showToast,
    trimmedNote,
  ]);

  const handleAnswerChange = (index: number, value: string) => {
    setAnswers((prev) => prev.map((item, idx) => (idx === index ? value : item)));
  };

  /** 渲染未配置模型（HTTP 400）的温润离线保护引导条。 */
  const renderUnconfiguredBanner = () => {
    if (!unconfiguredNotice) return null;
    return (
      <div
        role="status"
        className="reflection-panel-enter mt-3 flex flex-col gap-2.5 p-3.5"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--status-off-soft)',
          border: '1px solid var(--status-off-border)',
        }}
      >
        <div className="flex items-start gap-2.5">
          <Sparkles
            className="mt-0.5 h-4 w-4 shrink-0"
            strokeWidth={2}
            style={{ color: 'var(--status-off)' }}
          />
          <div className="min-w-0 flex-1">
            <div
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              小结已离线保存；配置大模型后可解锁费曼拷打
            </div>
            <p
              className="mt-0.5 mb-0 text-[11px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {unconfiguredNotice}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pl-6">
          <button
            type="button"
            onClick={() => openSettings('llm')}
            className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
            }}
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={2} />
            <span>去配置模型</span>
          </button>

          <button
            type="button"
            disabled={probing || evaluating}
            onClick={() => {
              if (step === 'probe') {
                void handleSubmitEvaluation();
              } else {
                void handleSaveAndProbe();
              }
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <RotateCcw className="h-3 w-3" strokeWidth={2} />
            <span>配置好了，重试</span>
          </button>
        </div>
      </div>
    );
  };

  /** 渲染常规错误横幅（始终提醒心得已安全留存）。 */
  const renderErrorBanner = () => {
    if (!errorMessage) return null;
    return (
      <div
        role="alert"
        className="reflection-panel-enter mt-3 flex items-start gap-2.5 px-3.5 py-2.5"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--status-bad-soft)',
          border: '1px solid var(--status-bad-border)',
        }}
      >
        <AlertCircle
          className="mt-0.5 h-4 w-4 shrink-0"
          strokeWidth={2}
          style={{ color: 'var(--status-bad)' }}
        />
        <div className="min-w-0 flex-1">
          <p
            className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{ color: 'var(--text-primary)' }}
          >
            {errorMessage}
          </p>
          {savedReflection && (
            <p
              className="mt-0.5 mb-0 text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              你的学习心得已安全离线落盘，未丢失，可随时重试。
            </p>
          )}
        </div>
      </div>
    );
  };

  // ---------------- 步骤 3：核心认知卡诞生回执 ----------------
  if (step === 'result' && evalResult) {
    const masteryMeta = getMasteryMeta(evalResult.mastery_level);
    const cardLines = splitKnowledgeCardLines(evalResult.knowledge_card);
    const latencyLabel = formatLatencyHint(evalResult.latency_ms);

    return (
      <div
        className="reflection-card-bloom flex flex-col gap-3.5"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          padding: isCompact ? '14px' : '16px',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        {/* 头部成就感徽标 + 掌握度星级 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
              style={{
                backgroundColor: masteryMeta.softBgVar,
                border: `1px solid ${masteryMeta.borderVar}`,
                color: masteryMeta.colorVar,
              }}
            >
              <Award className="h-4 w-4" strokeWidth={2} />
            </span>
            <div>
              <div
                className="text-[length:var(--font-size-sm)] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                核心认知卡已生成并归档
              </div>
              <div
                className="mt-0.5 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {masteryMeta.description}
                {latencyLabel ? ` · ${latencyLabel}` : ''}
              </div>
            </div>
          </div>

          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[length:var(--font-size-xs)] font-semibold"
            style={{
              backgroundColor: masteryMeta.softBgVar,
              border: `1px solid ${masteryMeta.borderVar}`,
              color: masteryMeta.colorVar,
            }}
          >
            <span className="inline-flex items-center gap-0.5" aria-hidden="true">
              {[1, 2, 3].map((starIdx) => (
                <Star
                  key={starIdx}
                  className="h-3 w-3"
                  strokeWidth={2}
                  style={{
                    fill: starIdx <= masteryMeta.stars ? 'currentColor' : 'transparent',
                    opacity: starIdx <= masteryMeta.stars ? 1 : 0.35,
                  }}
                />
              ))}
            </span>
            <span>{masteryMeta.label}</span>
          </span>
        </div>

        {/* 核心认知卡主体 */}
        <div
          className="knowledge-card-surface relative overflow-hidden px-4 py-3.5"
          style={{ borderRadius: 'var(--radius-md)' }}
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-0 w-[3.5px]"
            style={{ backgroundColor: 'var(--warm-wood)' }}
          />
          <div className="mb-2 flex items-center gap-1.5">
            <Sparkles
              className="h-3.5 w-3.5"
              strokeWidth={2}
              style={{ color: 'var(--warm-wood)' }}
            />
            <span
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--warm-wood)' }}
            >
              核心认知卡
            </span>
          </div>
          <div
            className="flex flex-col gap-1.5 text-[length:var(--font-size-sm)] leading-relaxed"
            style={{ color: 'var(--text-primary)' }}
          >
            {cardLines.length > 0 ? (
              cardLines.map((line, idx) => (
                <p key={idx} className="m-0">
                  {line}
                </p>
              ))
            ) : (
              <p className="m-0 whitespace-pre-line">{evalResult.knowledge_card}</p>
            )}
          </div>
        </div>

        {/* 逐题简评 */}
        {finalQaItems.length > 0 && (
          <div className="flex flex-col gap-2">
            <span
              className="text-[length:var(--font-size-xs)] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              费曼拷打逐题点评
            </span>
            {finalQaItems.map((item, idx) => (
              <div
                key={idx}
                className="flex flex-col gap-1.5 px-3.5 py-2.5"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="text-[length:var(--font-size-xs)] font-medium leading-snug"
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
                  style={{ color: 'var(--text-muted)' }}
                >
                  我的回答：{item.user_answer || '（跳过未作答）'}
                </div>
                {item.feedback && (
                  <div
                    className="rounded px-2.5 py-1.5 text-[length:var(--font-size-xs)] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <strong style={{ color: 'var(--accent)', fontWeight: 600 }}>AI 点评：</strong>
                    {item.feedback}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* 薄弱点巩固建议 gap_tip */}
        {evalResult.gap_tip.trim().length > 0 && (
          <div
            className="flex items-start gap-2.5 px-3.5 py-2.5"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
            }}
          >
            <Lightbulb
              className="mt-0.5 h-4 w-4 shrink-0"
              strokeWidth={2}
              style={{ color: 'var(--accent)' }}
            />
            <div className="min-w-0 text-[length:var(--font-size-xs)] leading-relaxed">
              <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                下次巩固提示：
              </span>
              <span style={{ color: 'var(--text-primary)' }}>{evalResult.gap_tip}</span>
            </div>
          </div>
        )}

        {/* 抽屉/卡片补验场景下的收起完成按钮 */}
        {onCancel && (
          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
              }}
            >
              <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2} />
              <span>完成并查看归档</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  // ---------------- 步骤 2：AI 费曼 1~2 题精准拷打 ----------------
  if (step === 'probe' && probeResult) {
    const latencyLabel = formatLatencyHint(probeResult.latency_ms);
    return (
      <div
        className="reflection-panel-enter flex flex-col gap-3.5"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--accent-border)',
          padding: isCompact ? '14px' : '16px',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        {/* 头部步骤标识 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className="flex h-6 w-6 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <Brain className="h-3.5 w-3.5" strokeWidth={2} />
            </span>
            <span
              className="text-[length:var(--font-size-sm)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              AI 费曼精准追问
            </span>
            <span
              className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              共 {probeResult.questions.length} 题
            </span>
          </div>

          {latencyLabel && (
            <span
              className="font-[family-name:var(--font-mono)] text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              出题耗时 {latencyLabel}
            </span>
          )}
        </div>

        {/* AI 简短诊断 */}
        {probeResult.diagnosis.trim().length > 0 && (
          <div
            className="flex items-start gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--warm-wood-soft)',
              color: 'var(--text-primary)',
            }}
          >
            <Sparkles
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              strokeWidth={2}
              style={{ color: 'var(--warm-wood)' }}
            />
            <div className="min-w-0">
              <span className="font-semibold" style={{ color: 'var(--warm-wood)' }}>
                初步诊断：
              </span>
              <span>{probeResult.diagnosis}</span>
            </div>
          </div>
        )}

        {/* 1~2 题追问作答卡片 */}
        <div className="flex flex-col gap-3">
          {probeResult.questions.map((question, idx) => (
            <div
              key={idx}
              className="flex flex-col gap-2 p-3"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <label
                htmlFor={`feynman-answer-${savedReflection?.id ?? 'new'}-${idx}`}
                className="text-[length:var(--font-size-xs)] font-medium leading-relaxed"
                style={{ color: 'var(--text-primary)' }}
              >
                <span
                  className="mr-1.5 inline-block rounded px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  追问 {idx + 1}
                </span>
                {question}
              </label>

              <textarea
                id={`feynman-answer-${savedReflection?.id ?? 'new'}-${idx}`}
                rows={2}
                maxLength={MAX_ANSWER_LENGTH}
                disabled={evaluating}
                value={answers[idx] ?? ''}
                onChange={(e) => handleAnswerChange(idx, e.target.value)}
                placeholder="用自己的大白话简短作答即可；如果不确定，也可以直接写下卡住的地方（可留空）"
                className="reflection-textarea w-full resize-y px-3 py-2 text-[length:var(--font-size-xs)] leading-relaxed disabled:opacity-60"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          ))}
        </div>

        {renderUnconfiguredBanner()}
        {renderErrorBanner()}

        {/* 提交与降级操作行 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            disabled={evaluating}
            onClick={() => {
              setErrorMessage(null);
              setUnconfiguredNotice(null);
              if (onCancel && variant === 'supplement') {
                onCancel();
              } else {
                setStep('saved-offline');
              }
            }}
            className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-muted)',
            }}
          >
            <span>暂不作答，保留纯小结</span>
          </button>

          <button
            type="button"
            disabled={evaluating}
            onClick={() => void handleSubmitEvaluation()}
            className="inline-flex cursor-pointer items-center justify-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-65"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              boxShadow: 'var(--shadow-xs)',
            }}
          >
            {evaluating ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                <span>正在评估并提炼认知卡...</span>
              </>
            ) : (
              <>
                <Send className="h-3.5 w-3.5" strokeWidth={2} />
                <span>提交回答 · 提炼核心认知卡</span>
              </>
            )}
          </button>
        </div>
      </div>
    );
  }

  // ---------------- 步骤 1B：已离线保存纯小结的温和确认态 ----------------
  if (step === 'saved-offline' && savedReflection) {
    return (
      <div
        className="reflection-panel-enter flex flex-col gap-3"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--status-on-soft)',
          border: '1px solid var(--status-on-border)',
          padding: isCompact ? '13px' : '15px',
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2
              className="h-4 w-4 shrink-0"
              strokeWidth={2}
              style={{ color: 'var(--status-on)' }}
            />
            <span
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              小结已离线安全保存至学习记录
            </span>
          </div>

          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-label="收起小结面板"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          )}
        </div>

        <p
          className="m-0 whitespace-pre-line rounded px-3 py-2 text-[length:var(--font-size-xs)] leading-relaxed"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          {savedReflection.user_note}
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={probing}
            onClick={() => {
              setErrorMessage(null);
              setUnconfiguredNotice(null);
              setStep('note');
            }}
            className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <Pencil className="h-3 w-3" strokeWidth={2} />
            <span>继续修改心得</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={probing}
              onClick={() => void handleSaveAndProbe()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:opacity-65"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
              }}
            >
              {probing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                  <span>正在生成费曼追问...</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>顺便 AI 费曼抽查</span>
                </>
              )}
            </button>

            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex cursor-pointer items-center px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                完成
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---------------- 步骤 1：10 秒极简小结（100% 离线可用） ----------------
  const promptText =
    variant === 'drawer'
      ? '用 1~2 句大白话写下这一天真正学懂了什么，或卡在了哪（选填）'
      : variant === 'supplement'
        ? '确认或补充你的大白话心得，AI 将据此出 1~2 道精准费曼追问'
        : '用 1~2 句大白话写下你刚才真正学懂了什么，或卡在了哪（选填）';

  return (
    <div
      className="reflection-panel-enter flex flex-col"
      style={{
        borderRadius: 'var(--radius-md)',
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-default)',
        padding: isCompact ? '13px' : '15px',
      }}
    >
      {/* 顶部温和提示与可选关闭 */}
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Sparkles
              className="h-3.5 w-3.5 shrink-0"
              strokeWidth={2}
              style={{ color: 'var(--warm-wood)' }}
            />
            <span
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {variant === 'supplement'
                ? '补做 AI 费曼验收'
                : variant === 'drawer'
                  ? '补记学习小结与费曼自检'
                  : '10 秒极简收工小结 · 可选 AI 费曼抽查'}
            </span>
          </div>
          <p
            className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {promptText}
          </p>
        </div>

        {onCancel && !probing && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="收起小结输入框"
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        )}
      </div>

      {/* 可选上下文提示（仅在未于父级展示或补记时辅助提示） */}
      {variant === 'supplement' && (goalTitle || taskTitle) && (
        <div
          className="mb-2 truncate text-[11px]"
          style={{ color: 'var(--text-muted)' }}
        >
          关联上下文：{[goalTitle, taskTitle].filter(Boolean).join(' · ')}
        </div>
      )}

      {/* 大白话心得输入框 */}
      <textarea
        rows={isCompact ? 3 : 3}
        maxLength={MAX_NOTE_LENGTH}
        disabled={savingNote || probing}
        value={userNote}
        onChange={(e) => {
          setUserNote(e.target.value);
          if (errorMessage) setErrorMessage(null);
        }}
        placeholder="例如：今天搞懂了递归的终止条件必须先于递推调用，但尾递归优化还不太确定怎么触发……"
        className="reflection-textarea w-full resize-y px-3 py-2.5 text-[length:var(--font-size-sm)] leading-relaxed disabled:opacity-60"
        style={{
          borderRadius: 'var(--radius-sm)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
      />

      {/* 字数轻提示（仅写得较长时显示，保持视觉极简） */}
      {userNote.length > 1500 && (
        <div
          className="mt-1 text-right font-[family-name:var(--font-mono)] text-[10.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {userNote.length} / {MAX_NOTE_LENGTH}
        </div>
      )}

      {renderUnconfiguredBanner()}
      {renderErrorBanner()}

      {/* 操作双按钮：左侧离线纯保存，右侧主按钮「保存并 AI 费曼抽查」 */}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {variant !== 'supplement' && (
          <button
            type="button"
            disabled={savingNote || probing || !trimmedNote}
            title={!trimmedNote ? '先写 1 句大白话心得再保存' : '不调用大模型，直接离线留存'}
            onClick={() => void handleSaveOfflineOnly()}
            className="inline-flex cursor-pointer items-center justify-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            {savingNote ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                <span>保存中...</span>
              </>
            ) : (
              <>
                <BookmarkCheck className="h-3.5 w-3.5" strokeWidth={2} />
                <span>仅保存小结</span>
              </>
            )}
          </button>
        )}

        <button
          type="button"
          disabled={savingNote || probing || !trimmedNote}
          title={
            !trimmedNote
              ? '先写 1 句大白话心得再触发费曼抽查'
              : '先离线保存心得，随即由 AI 出 1~2 道费曼拷打题'
          }
          onClick={() => void handleSaveAndProbe()}
          className="inline-flex cursor-pointer items-center justify-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          {probing ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
              <span>AI 正在出费曼题...</span>
            </>
          ) : (
            <>
              <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
              <span>
                {variant === 'supplement' ? '开始 AI 费曼抽查' : '保存并 AI 费曼抽查'}
              </span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
