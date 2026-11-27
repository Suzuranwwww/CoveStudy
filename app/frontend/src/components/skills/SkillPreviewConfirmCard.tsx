/**
 * 统一「Skill 安全预览确认与一键浓缩」收口卡片组件（SkillPreviewConfirmCard）。
 *
 * 复用场景：
 * 1. `GoalSkillDrawer` 内联收口（通道 ① 本地上传 / 通道 ② Git 拉取 / 通道 ③ AI 定制 / 手动编写共用）；
 * 2. `CopilotChatView` 对话框快捷粘贴 Git 命令 / GitHub 链接或输入 `/install` 后的独立浮层确认卡。
 *
 * 核心能力：
 * - 可编辑名称（≤60）、适用场景（≤200）、核心指令正文（≤6000）并实时显示字数与省流健康灯；
 * - 超过 2000 字时温和提醒并提供「一键 AI 浓缩至 1500 字内」（支持撤销浓缩，同步刷新左下角模型健康灯）；
 * - 显式确认绑定目标（已满 2 个上限时自动取消默认勾选并温和提示先存本地技能库），确认后调用 `POST /api/skills` 落盘。
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  Loader2,
  Puzzle,
  Scissors,
  Settings,
  ShieldCheck,
  Sparkles,
  Target,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  getSkillCharHealth,
  getSkillSourceLabel,
  type SkillDraftData,
} from '@/components/skills/skillUtils';
import {
  SKILL_ACTIVE_LIMIT,
  SKILL_DESC_MAX,
  SKILL_INJECT_MAX_CHARS,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NAME_MAX,
  SKILL_NEEDS_CONDENSE_CHARS,
  type GoalOut,
  type SkillOut,
} from '@/types/api';
import '@/components/skills/skills.css';

export interface SkillPreviewConfirmCardProps {
  /** 待确认的草案数据 */
  draft: SkillDraftData;
  /** 呈现形态：inline（嵌于抽屉内）或 modal（对话窗快捷拉取弹出浮层） */
  variant?: 'inline' | 'modal';
  /** 当前上下文关联目标（通用模式下为 null） */
  targetGoal: GoalOut | null;
  /** 当前关联目标已激活的 Skill 数量（用于判断是否触及 2 个上限） */
  targetGoalActiveCount?: number;
  /** 是否允许在确认卡内切换要绑定的目标（对话窗快捷安装默认开启） */
  allowGoalPicker?: boolean;
  /** 可供选择绑定的活跃学习目标列表（allowGoalPicker 为 true 时生效） */
  availableGoals?: GoalOut[];
  /** 返回 / 取消按钮文案 */
  backLabel?: string;
  /** 返回上一步或关闭确认卡 */
  onBack: () => void;
  /** 落盘成功回调，透传新建 Skill 与实际绑定的目标 ID（未绑定则为 null） */
  onSaved: (created: SkillOut, boundGoalId: number | null) => void;
  /** 通知父容器当前是否处于浓缩/保存忙碌态（用于拦截 ESC 防误关） */
  onBusyChange?: (busy: boolean) => void;
}

interface SnapshotBeforeCondense {
  name: string;
  description: string;
  instructions: string;
  prevChars: number;
  nextChars: number;
  totalTokens: number;
  latencyMs: number;
}

export function SkillPreviewConfirmCard({
  draft,
  variant = 'inline',
  targetGoal,
  targetGoalActiveCount = 0,
  allowGoalPicker = false,
  availableGoals = [],
  backLabel,
  onBack,
  onSaved,
  onBusyChange,
}: SkillPreviewConfirmCardProps) {
  const { llmHealth, openSettings, refreshLlmHealth, settingsOpen, showToast } = useApp();

  // 可编辑表单字段
  const [name, setName] = useState<string>(draft.name);
  const [description, setDescription] = useState<string>(draft.description);
  const [instructions, setInstructions] = useState<string>(draft.instructions);

  // 目标绑定状态（区分固定目标勾选模式 vs 下拉选择器模式）
  const [bindToFixedGoal, setBindToFixedGoal] = useState<boolean>(
    targetGoal !== null && targetGoalActiveCount < SKILL_ACTIVE_LIMIT,
  );
  const [pickedGoalId, setPickedGoalId] = useState<number | null>(targetGoal?.id ?? null);
  const [goalCountsMap, setGoalCountsMap] = useState<Record<number, number>>(() =>
    targetGoal ? { [targetGoal.id]: targetGoalActiveCount } : {},
  );
  const [checkingGoalSlot, setCheckingGoalSlot] = useState<boolean>(false);

  // 浓缩与提交状态
  const [condensing, setCondensing] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [offlineCondenseHint, setOfflineCondenseHint] = useState<string | null>(null);
  const [condenseSnapshot, setCondenseSnapshot] = useState<SnapshotBeforeCondense | null>(null);

  const mountedRef = useRef<boolean>(true);
  const slotCheckSeqRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 外部草案变更时同步重置表单
  useEffect(() => {
    setName(draft.name);
    setDescription(draft.description);
    setInstructions(draft.instructions);
    setErrorMessage(null);
    setOfflineCondenseHint(null);
    setCondenseSnapshot(null);
  }, [draft]);

  // 同步外部目标与已绑数量
  useEffect(() => {
    setBindToFixedGoal(targetGoal !== null && targetGoalActiveCount < SKILL_ACTIVE_LIMIT);
    setPickedGoalId(targetGoal?.id ?? null);
    if (targetGoal) {
      setGoalCountsMap((prev) => ({ ...prev, [targetGoal.id]: targetGoalActiveCount }));
    }
  }, [targetGoal, targetGoalActiveCount]);

  const isBusy = condensing || saving;

  useEffect(() => {
    onBusyChange?.(isBusy);
    return () => onBusyChange?.(false);
  }, [isBusy, onBusyChange]);

  // 浮层模式下支持 ESC 快捷关闭（请求进行中或偏好设置打开时屏蔽）
  useEffect(() => {
    if (variant !== 'modal') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || settingsOpen) return;
      if (event.key === 'Escape' && !isBusy) {
        onBack();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [variant, isBusy, onBack, settingsOpen]);

  // 下拉切换目标时，按需查询该目标当前激活 Skill 数，防止盲绑撞 2 个上限
  const handlePickedGoalChange = async (rawValue: string) => {
    const nextId = rawValue ? Number(rawValue) : null;
    setPickedGoalId(nextId);
    setErrorMessage(null);

    if (nextId === null || goalCountsMap[nextId] !== undefined) {
      return;
    }

    const seq = ++slotCheckSeqRef.current;
    setCheckingGoalSlot(true);
    try {
      const bindings = await api.getGoalSkills(nextId);
      if (!mountedRef.current || seq !== slotCheckSeqRef.current) return;
      const activeCount = bindings.filter((item) => item.enabled).length;
      setGoalCountsMap((prev) => ({ ...prev, [nextId]: activeCount }));
    } catch {
      // 查询失败不阻断，最终落盘时后端仍有原子校验兜底
    } finally {
      if (mountedRef.current && seq === slotCheckSeqRef.current) {
        setCheckingGoalSlot(false);
      }
    }
  };

  // 计算字数与健康灯
  const trimmedInstructions = instructions.trim();
  const charCount = trimmedInstructions.length;
  const charHealth = useMemo(() => getSkillCharHealth(charCount), [charCount]);
  const needsCondense = charCount > SKILL_NEEDS_CONDENSE_CHARS;
  const isOverStorageLimit = charCount > SKILL_INSTRUCTIONS_MAX;

  // 解析最终生效的绑定目标与上限态
  const activeGoalForBind = useMemo(() => {
    if (allowGoalPicker) {
      if (pickedGoalId === null) return null;
      if (targetGoal && targetGoal.id === pickedGoalId) return targetGoal;
      return availableGoals.find((g) => g.id === pickedGoalId) ?? null;
    }
    return targetGoal;
  }, [allowGoalPicker, availableGoals, pickedGoalId, targetGoal]);

  const activeGoalSlotCount = useMemo(() => {
    if (!activeGoalForBind) return 0;
    if (goalCountsMap[activeGoalForBind.id] !== undefined) {
      return goalCountsMap[activeGoalForBind.id];
    }
    return targetGoal && activeGoalForBind.id === targetGoal.id ? targetGoalActiveCount : 0;
  }, [activeGoalForBind, goalCountsMap, targetGoal, targetGoalActiveCount]);

  const isSelectedGoalFull =
    activeGoalForBind !== null && activeGoalSlotCount >= SKILL_ACTIVE_LIMIT;

  const effectiveBindGoalId: number | null = useMemo(() => {
    if (allowGoalPicker) {
      if (!activeGoalForBind || isSelectedGoalFull) return null;
      return activeGoalForBind.id;
    }
    if (!targetGoal || targetGoalActiveCount >= SKILL_ACTIVE_LIMIT || !bindToFixedGoal) {
      return null;
    }
    return targetGoal.id;
  }, [
    allowGoalPicker,
    activeGoalForBind,
    isSelectedGoalFull,
    targetGoal,
    targetGoalActiveCount,
    bindToFixedGoal,
  ]);

  /** 通道 ③：一键 AI 浓缩超长指令至 1500 字内（只读不写库，同步刷新模型健康灯）。 */
  const handleCondense = async () => {
    if (isBusy || !trimmedInstructions) return;
    setErrorMessage(null);
    setOfflineCondenseHint(null);

    if (llmHealth?.status === 'off') {
      setOfflineCondenseHint(
        '当前未配置大模型，无法自动浓缩；你可以直接精简后保存，或前往配置模型后再一键浓缩。',
      );
      return;
    }

    const prevName = name;
    const prevDesc = description;
    const prevInst = instructions;
    const prevChars = trimmedInstructions.length;

    setCondensing(true);
    try {
      const res = await api.aiCondenseSkill({
        raw_text: trimmedInstructions,
        name: name.trim(),
      });
      if (!mountedRef.current) return;

      const nextName = res.name.trim() || prevName;
      const nextDesc = res.description.trim() || prevDesc;
      const nextInst = res.instructions.trim();

      setName(nextName);
      setDescription(nextDesc);
      setInstructions(nextInst);
      setCondenseSnapshot({
        name: prevName,
        description: prevDesc,
        instructions: prevInst,
        prevChars,
        nextChars: nextInst.length,
        totalTokens: res.total_tokens,
        latencyMs: res.latency_ms,
      });
      showToast(`已完成 AI 浓缩（${prevChars} 字 → ${nextInst.length} 字）`, 'success');
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 400) {
        setOfflineCondenseHint(error.detail);
      } else {
        setErrorMessage(
          getFriendlyErrorMessage(error, 'AI 浓缩暂时未能完成，请重试或手动精简后保存'),
        );
      }
    } finally {
      if (mountedRef.current) {
        setCondensing(false);
      }
      void refreshLlmHealth();
    }
  };

  /** 撤销最近一次 AI 浓缩，恢复原草案文本。 */
  const handleUndoCondense = () => {
    if (!condenseSnapshot || isBusy) return;
    setName(condenseSnapshot.name);
    setDescription(condenseSnapshot.description);
    setInstructions(condenseSnapshot.instructions);
    setCondenseSnapshot(null);
  };

  /** 最终确认落盘（调用 `POST /api/skills`，可选同事务一步绑定目标）。 */
  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) return;

    const cleanName = name.trim();
    const cleanDesc = description.trim();
    const cleanInstructions = instructions.trim();

    if (!cleanName) {
      setErrorMessage('请填写技能名称（1~60 字）');
      return;
    }
    if (cleanName.length > SKILL_NAME_MAX) {
      setErrorMessage(`技能名称最多 ${SKILL_NAME_MAX} 字，请精简后再保存`);
      return;
    }
    if (cleanDesc.length > SKILL_DESC_MAX) {
      setErrorMessage(`适用场景说明最多 ${SKILL_DESC_MAX} 字`);
      return;
    }
    if (!cleanInstructions) {
      setErrorMessage('请填写核心执行指令正文');
      return;
    }
    if (cleanInstructions.length > SKILL_INSTRUCTIONS_MAX) {
      setErrorMessage(
        `核心指令正文最多 ${SKILL_INSTRUCTIONS_MAX} 字，建议先点击「一键 AI 浓缩」再保存`,
      );
      return;
    }

    setSaving(true);
    setErrorMessage(null);
    try {
      const created = await api.createSkill({
        name: cleanName,
        description: cleanDesc,
        instructions: cleanInstructions,
        source_type: draft.source_type,
        source_ref: draft.source_ref.slice(0, 300),
        bind_goal_id: effectiveBindGoalId,
      });
      if (!mountedRef.current) return;
      onSaved(created, effectiveBindGoalId);
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(
        getFriendlyErrorMessage(error, '保存 Skill 失败，请检查输入内容或目标绑定状态后重试'),
      );
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const sourceLabel = getSkillSourceLabel(draft.source_type);
  const submitButtonLabel = effectiveBindGoalId !== null ? '确认安装并生效' : '保存到本地技能库';

  const cardBody = (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
      {/* 顶部来源追溯与纯文本安全徽标 */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
        style={{
          borderRadius: 'var(--radius-sm)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className="inline-flex shrink-0 items-center gap-1 px-2 py-0.5 font-semibold"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <Puzzle className="h-3 w-3" strokeWidth={2} />
            <span>{sourceLabel}</span>
          </span>

          <span
            className="inline-flex shrink-0 items-center gap-1 px-2 py-0.5 font-medium"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--status-on-soft)',
              color: 'var(--status-on)',
            }}
          >
            <ShieldCheck className="h-3 w-3" strokeWidth={2} />
            <span>纯文本安全沙箱</span>
          </span>

          {draft.source_ref && (
            <span
              className="max-w-[240px] truncate font-[family-name:var(--font-mono)] text-[11px]"
              style={{ color: 'var(--text-muted)' }}
              title={draft.source_ref}
            >
              {draft.source_ref}
            </span>
          )}
        </div>

        {(draft.ai_total_tokens || draft.ai_latency_ms) && (
          <div
            className="inline-flex shrink-0 items-center gap-2 font-[family-name:var(--font-mono)] text-[11px] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
          >
            {draft.ai_total_tokens ? (
              <span className="inline-flex items-center gap-0.5">
                <Zap className="h-3 w-3" strokeWidth={2} />
                {draft.ai_total_tokens}
              </span>
            ) : null}
            {draft.ai_latency_ms ? (
              <span className="inline-flex items-center gap-0.5">
                <Clock className="h-3 w-3" strokeWidth={2} />
                {(draft.ai_latency_ms / 1000).toFixed(1)}s
              </span>
            ) : null}
          </div>
        )}
      </div>

      {/* 原始文档超 6000 字已被后端截断时的温和提醒 */}
      {draft.truncated && (
        <div
          className="flex items-start gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--warm-wood-soft)',
            color: 'var(--text-primary)',
          }}
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            style={{ color: 'var(--warm-wood)' }}
            strokeWidth={2}
          />
          <span className="leading-relaxed">
            原文档共 {draft.raw_char_count ?? charCount} 字，已按安全上限截取前{' '}
            {SKILL_INSTRUCTIONS_MAX} 字；强烈建议先点下方「一键 AI 浓缩」提炼为 1500 字内高密度指令。
          </span>
        </div>
      )}

      {/* 名称输入 */}
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <label
            htmlFor="skill-preview-name"
            className="text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            技能名称 *
          </label>
          <span
            className="font-[family-name:var(--font-mono)] text-[11px] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
          >
            {name.trim().length} / {SKILL_NAME_MAX}
          </span>
        </div>
        <input
          id="skill-preview-name"
          type="text"
          maxLength={SKILL_NAME_MAX}
          disabled={isBusy}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如：考公行测速算与申论导师"
          className="skill-input-ring w-full px-3 py-2 text-[length:var(--font-size-sm)] font-medium disabled:opacity-60"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      {/* 一句话适用场景 */}
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <label
            htmlFor="skill-preview-desc"
            className="text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            适用场景说明（可选）
          </label>
          <span
            className="font-[family-name:var(--font-mono)] text-[11px] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
          >
            {description.trim().length} / {SKILL_DESC_MAX}
          </span>
        </div>
        <input
          id="skill-preview-desc"
          type="text"
          maxLength={SKILL_DESC_MAX}
          disabled={isBusy}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="一句话描述该技能适合解决什么问题，例如：资料分析截位直除与错因纠偏"
          className="skill-input-ring w-full px-3 py-1.5 text-[length:var(--font-size-xs)] disabled:opacity-60"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      {/* 核心执行指令正文 + 实时字数与健康灯 */}
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor="skill-preview-instructions"
            className="text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            核心执行指令正文 *
          </label>
          <div className="flex items-center gap-2 text-[11px]">
            <span
              className="rounded-full px-2 py-0.5 font-medium"
              style={
                charHealth.tone === 'over'
                  ? {
                      backgroundColor: 'var(--status-bad-soft)',
                      color: 'var(--status-bad)',
                    }
                  : charHealth.tone === 'warn'
                    ? {
                        backgroundColor: 'var(--status-off-soft)',
                        color: 'var(--status-off)',
                      }
                    : {
                        backgroundColor: 'var(--status-on-soft)',
                        color: 'var(--status-on)',
                      }
              }
            >
              {charHealth.label}
            </span>
            <span
              className="font-[family-name:var(--font-mono)] tabular-nums"
              style={{
                color: isOverStorageLimit
                  ? 'var(--status-bad)'
                  : needsCondense
                    ? 'var(--status-off)'
                    : 'var(--text-muted)',
              }}
            >
              {charCount} / {SKILL_INSTRUCTIONS_MAX} 字
            </span>
          </div>
        </div>

        <textarea
          id="skill-preview-instructions"
          rows={variant === 'modal' ? 9 : 8}
          disabled={isBusy}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="写入清晰的导师角色、解题或拆解步骤、提问纠偏风格与简洁输出要求（推荐 400~1500 字，低 Token 高命中）…"
          className="skill-input-ring w-full resize-y px-3 py-2.5 text-[length:var(--font-size-xs)] leading-relaxed disabled:opacity-60"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: `1px solid ${isOverStorageLimit ? 'var(--status-bad-border)' : 'var(--border-default)'}`,
            color: 'var(--text-primary)',
            minHeight: '150px',
          }}
        />

        {/* 超 2000 字温和提醒 + 一键 AI 浓缩按钮 */}
        {needsCondense && (
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--status-off-soft)',
              border: '1px solid var(--status-off-border)',
              color: 'var(--text-primary)',
            }}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Scissors
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--status-off)' }}
                strokeWidth={2}
              />
              <span className="leading-relaxed">
                指令较长（{charCount} 字）可能增加 Token 消耗，且单条注入模型上限为{' '}
                {SKILL_INJECT_MAX_CHARS} 字。
              </span>
            </div>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCondense()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-3 py-1.5 font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              {condensing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                  <span>正在浓缩…</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>一键 AI 浓缩至 1500 字内</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* 离线点击浓缩时的温润提示 */}
        {offlineCondenseHint && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--warm-wood-soft)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            <span className="min-w-0 flex-1 leading-relaxed">{offlineCondenseHint}</span>
            <button
              type="button"
              onClick={() => openSettings('llm')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 px-2.5 py-1 font-semibold"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--accent)',
              }}
            >
              <Settings className="h-3 w-3" strokeWidth={2} />
              <span>去配置模型</span>
            </button>
          </div>
        )}

        {/* 浓缩完成回执 + 一键撤销 */}
        {condenseSnapshot && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--status-on-soft)',
              border: '1px solid var(--status-on-border)',
              color: 'var(--status-on)',
            }}
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} />
              <span>
                已浓缩省流：{condenseSnapshot.prevChars} 字 → {condenseSnapshot.nextChars} 字
                {condenseSnapshot.totalTokens > 0
                  ? `（${condenseSnapshot.totalTokens} Tokens）`
                  : ''}
              </span>
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={handleUndoCondense}
              className="inline-flex cursor-pointer items-center gap-1 font-semibold underline underline-offset-2"
            >
              <Undo2 className="h-3 w-3" strokeWidth={2} />
              <span>撤销浓缩</span>
            </button>
          </div>
        )}
      </div>

      {/* 目标绑定配置区（专 Skill 专办核心） */}
      <div
        className="flex flex-col gap-2 px-3.5 py-3"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {allowGoalPicker ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="skill-confirm-goal-picker"
                className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                <Target className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                <span>安装后自动绑定并生效于</span>
              </label>
              {checkingGoalSlot && (
                <span
                  className="inline-flex items-center gap-1 text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>检查槽位…</span>
                </span>
              )}
            </div>

            <select
              id="skill-confirm-goal-picker"
              disabled={isBusy}
              value={pickedGoalId !== null ? String(pickedGoalId) : ''}
              onChange={(e) => void handlePickedGoalChange(e.target.value)}
              className="skill-input-ring w-full cursor-pointer px-3 py-2 text-[length:var(--font-size-xs)] font-medium disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <option value="">仅保存到本地技能库（暂不绑定目标）</option>
              {availableGoals.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  绑定到目标《{g.title}》{g.current_stage ? ` · ${g.current_stage}` : ''}
                </option>
              ))}
            </select>

            {isSelectedGoalFull && activeGoalForBind ? (
              <p
                className="m-0 text-[11.5px] leading-relaxed"
                style={{ color: 'var(--status-off)' }}
              >
                目标《{activeGoalForBind.title}》已激活 {SKILL_ACTIVE_LIMIT} 个 Skill（达单目标上限），本次将先保存到本地技能库，你可稍后在管理中心替换绑定。
              </p>
            ) : activeGoalForBind ? (
              <p
                className="m-0 text-[11.5px] leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                确认后将立即绑定到目标《{activeGoalForBind.title}》（当前已用 {activeGoalSlotCount}/
                {SKILL_ACTIVE_LIMIT} 个槽位），切到其他目标时自动卸载、绝不串味。
              </p>
            ) : (
              <p
                className="m-0 text-[11.5px] leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                当前未选择目标；保存到本地技能库后，可随时为任意学习目标一键装配。
              </p>
            )}
          </>
        ) : targetGoal ? (
          targetGoalActiveCount >= SKILL_ACTIVE_LIMIT ? (
            <div className="flex items-start gap-2 text-[length:var(--font-size-xs)]">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--status-off)' }}
                strokeWidth={2}
              />
              <span className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                当前目标《<strong style={{ color: 'var(--text-primary)' }}>{targetGoal.title}</strong>
                》已满 {SKILL_ACTIVE_LIMIT} 个激活 Skill，将先保存到本地技能库（可解绑旧 Skill 后再装配）。
              </span>
            </div>
          ) : (
            <label
              className="flex cursor-pointer items-start gap-2.5 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <input
                type="checkbox"
                disabled={isBusy}
                checked={bindToFixedGoal}
                onChange={(e) => setBindToFixedGoal(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
              />
              <span className="leading-relaxed">
                保存并直接绑定到当前目标《<strong>{targetGoal.title}</strong>》
                <span className="ml-1" style={{ color: 'var(--text-muted)' }}>
                  （已用 {targetGoalActiveCount}/{SKILL_ACTIVE_LIMIT}）
                </span>
              </span>
            </label>
          )
        ) : (
          <p
            className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            将保存到本地技能库，后续可在任意学习目标或 AI 伴学顶部随时一键装配。
          </p>
        )}
      </div>

      {/* 错误提示 */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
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

      {/* 底部操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          disabled={isBusy}
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          {variant === 'inline' && <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />}
          <span>{backLabel ?? (variant === 'modal' ? '取消' : '返回重新导入')}</span>
        </button>

        <button
          type="submit"
          disabled={isBusy || !name.trim() || !trimmedInstructions || isOverStorageLimit}
          className="inline-flex cursor-pointer items-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          {saving ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
              <span>保存中…</span>
            </>
          ) : (
            <>
              <Check className="h-3.5 w-3.5" strokeWidth={2.4} />
              <span>{submitButtonLabel}</span>
            </>
          )}
        </button>
      </div>
    </form>
  );

  if (variant === 'inline') {
    return <div className="skill-card-enter">{cardBody}</div>;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="skill-quick-install-title"
      className="fixed inset-0 z-[47] flex items-center justify-center p-4 sm:p-6"
      style={{
        backgroundColor: 'var(--bg-overlay)',
        backdropFilter: 'blur(5px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !isBusy) {
          onBack();
        }
      }}
    >
      <div
        className="skill-card-enter flex max-h-[88vh] w-full max-w-[640px] flex-col overflow-hidden"
        style={{
          borderRadius: 'var(--radius-xl)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
          color: 'var(--text-primary)',
        }}
      >
        {/* 浮层确认卡顶栏 */}
        <header
          className="flex shrink-0 items-center justify-between gap-3 px-5 py-4"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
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
              <ShieldCheck className="h-4.5 w-4.5" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2
                id="skill-quick-install-title"
                className="m-0 truncate text-[15.5px] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                Skill 安全安装预览确认
              </h2>
              <p
                className="m-0 mt-0.5 truncate text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                纯文本拉取完成（零脚本执行、零大模型 Token 消耗），确认微调后即可生效
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onBack}
            aria-label="关闭 Skill 预览确认卡"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </header>

        {/* 浮层滚动主体 */}
        <div className="flex-1 overflow-y-auto px-5 py-4">{cardBody}</div>
      </div>
    </div>
  );
}
