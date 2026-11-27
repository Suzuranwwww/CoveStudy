/**
 * 统一「Skill 安全预览确认、完整技能包展示与多 Skill 批量安装」收口卡片组件（SkillPreviewConfirmCard）。
 *
 * 复用场景：
 * 1. `GoalSkillDrawer` 内联收口（通道 ① 本地上传 / 通道 ② Git 拉取 / 通道 ③ AI 定制 / 手动编写共用）；
 * 2. `CopilotChatView` 对话框快捷粘贴 Git 命令 / GitHub 链接或输入 `/install` 后的独立浮层确认卡。
 *
 * 核心能力：
 * - 单文本 Skill：可编辑名称（≤60）、适用场景（≤200）、核心指令正文（≤6000），超 2000 字提供一键 AI 浓缩（可撤销）；
 * - 完整 Agent 技能包（`is_bundle === true`）：展示主纲/参考库/命令/总字数透明卡、可折叠参考文档与斜杠命令清单、
 *   安全忽略脚本告知，绝不弹出误导性「超 2000 字浓缩」警告，确认落盘时透传 `bundle_token` 无损保存；
 * - 多 Skill 仓库（`discovered_skills.length > 1`）：支持切换预览任意子包并勾选多个子包一键批量保存，
 *   超出当前目标 2 槽位上限时自动只绑定前 N 个可用槽位，其余自动存入本地技能库并温和提示。
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FileCode2,
  Layers,
  Loader2,
  Package,
  Puzzle,
  Scissors,
  Settings,
  ShieldCheck,
  Sparkles,
  Target,
  Terminal,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  formatCompactCharCount,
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
  type SkillCandidateOut,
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
  /** 单条落盘成功回调，透传新建 Skill 与实际绑定的目标 ID（未绑定则为 null） */
  onSaved: (created: SkillOut, boundGoalId: number | null) => void;
  /** 多 Skill 仓库勾选批量安装完成回调（不传时回退调用 onSaved） */
  onBatchSaved?: (
    createdList: SkillOut[],
    boundCount: number,
    boundGoalId: number | null,
  ) => void;
  /** 通知父容器当前是否处于浓缩/保存忙碌态（用于拦截 ESC 防误关） */
  onBusyChange?: (busy: boolean) => void;
}

interface CandidateEditFields {
  name: string;
  description: string;
  instructions: string;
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
  onBatchSaved,
  onBusyChange,
}: SkillPreviewConfirmCardProps) {
  const { llmHealth, openSettings, refreshLlmHealth, settingsOpen, showToast } = useApp();

  // 多 Skill 仓库识别（discovered_skills.length > 1 时启用切换预览 + 勾选批量安装）
  const multiCandidates: SkillCandidateOut[] | null = useMemo(() => {
    const list = draft.discovered_skills;
    return list && list.length > 1 ? list : null;
  }, [draft.discovered_skills]);

  const [activeCandidateIdx, setActiveCandidateIdx] = useState<number>(0);
  const [selectedCandidateIdxs, setSelectedCandidateIdxs] = useState<number[]>(() =>
    draft.discovered_skills && draft.discovered_skills.length > 1
      ? draft.discovered_skills.map((_, idx) => idx)
      : [0],
  );
  const [editsByIdx, setEditsByIdx] = useState<Record<number, CandidateEditFields>>({});

  // 可编辑表单字段（映射当前正在预览的条目）
  const [name, setName] = useState<string>(draft.name);
  const [description, setDescription] = useState<string>(draft.description);
  const [instructions, setInstructions] = useState<string>(draft.instructions);

  // 完整包可折叠明细开关
  const [showRefsList, setShowRefsList] = useState<boolean>(false);
  const [showCommandsList, setShowCommandsList] = useState<boolean>(false);
  const [showIgnoredScripts, setShowIgnoredScripts] = useState<boolean>(false);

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
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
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

  // 外部草案变更时同步重置表单与多技能选择态
  useEffect(() => {
    const list = draft.discovered_skills;
    const isMulti = Boolean(list && list.length > 1);
    const first = isMulti && list ? list[0] : null;
    setActiveCandidateIdx(0);
    setSelectedCandidateIdxs(isMulti && list ? list.map((_, idx) => idx) : [0]);
    setEditsByIdx({});
    setName(first ? first.name : draft.name);
    setDescription(first ? first.description : draft.description);
    setInstructions(first ? first.instructions : draft.instructions);
    setShowRefsList(false);
    setShowCommandsList(false);
    setShowIgnoredScripts(false);
    setErrorMessage(null);
    setOfflineCondenseHint(null);
    setCondenseSnapshot(null);
    setBatchProgress(null);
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

  /** 在多 Skill 仓库中切换当前预览子包，同时保留已编辑字段。 */
  const switchActiveCandidate = (nextIdx: number) => {
    if (!multiCandidates || nextIdx === activeCandidateIdx || isBusy) return;
    const nextEdits: Record<number, CandidateEditFields> = {
      ...editsByIdx,
      [activeCandidateIdx]: { name, description, instructions },
    };
    setEditsByIdx(nextEdits);
    setActiveCandidateIdx(nextIdx);

    const targetCand = multiCandidates[nextIdx];
    const savedEdit = nextEdits[nextIdx];
    setName(savedEdit ? savedEdit.name : targetCand.name);
    setDescription(savedEdit ? savedEdit.description : targetCand.description);
    setInstructions(savedEdit ? savedEdit.instructions : targetCand.instructions);
    setShowRefsList(false);
    setShowCommandsList(false);
    setShowIgnoredScripts(false);
    setErrorMessage(null);
    setOfflineCondenseHint(null);
    setCondenseSnapshot(null);
  };

  /** 勾选/取消勾选多 Skill 仓库中的子包。 */
  const toggleCandidateSelection = (idx: number) => {
    if (isBusy) return;
    setSelectedCandidateIdxs((prev) => {
      if (prev.includes(idx)) {
        return prev.filter((item) => item !== idx);
      }
      return [...prev, idx].sort((a, b) => a - b);
    });
    setErrorMessage(null);
  };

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

  // 当前预览子包的元信息（多 Skill 时取 activeCandidateIdx，单 Skill 时取 draft）
  const activeCandidate = multiCandidates ? multiCandidates[activeCandidateIdx] ?? null : null;
  const activeIsBundle = Boolean(activeCandidate ? activeCandidate.is_bundle : draft.is_bundle);
  const activeBundleToken = activeCandidate
    ? activeCandidate.bundle_token
    : (draft.bundle_token ?? '');
  const activeReferenceFiles = activeCandidate
    ? activeCandidate.reference_files
    : (draft.reference_files ?? []);
  const activeCommands = activeCandidate ? activeCandidate.commands : (draft.commands ?? []);
  const activeIgnoredScripts = activeCandidate
    ? activeCandidate.ignored_scripts
    : (draft.ignored_scripts ?? []);
  const activeRawCharCount = activeCandidate
    ? activeCandidate.raw_char_count
    : (draft.raw_char_count ?? 0);
  const activeTotalPackageChars = activeCandidate
    ? activeCandidate.total_package_chars
    : (draft.total_package_chars ?? 0);
  const activeTruncated = Boolean(activeCandidate ? activeCandidate.truncated : draft.truncated);

  // 计算字数与健康灯（完整技能包不弹出超 2000 字浓缩提醒）
  const trimmedInstructions = instructions.trim();
  const charCount = trimmedInstructions.length;
  const charHealth = useMemo(() => getSkillCharHealth(charCount), [charCount]);
  const needsCondense = !activeIsBundle && charCount > SKILL_NEEDS_CONDENSE_CHARS;
  const isOverStorageLimit = charCount > SKILL_INSTRUCTIONS_MAX;

  // 多选批量安装状态
  const isBatchMode = Boolean(multiCandidates && selectedCandidateIdxs.length > 1);
  const selectedCount = multiCandidates ? selectedCandidateIdxs.length : 1;

  // 解析最终生效的绑定目标与可用槽位数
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

  const remainingGoalSlots = activeGoalForBind
    ? Math.max(0, SKILL_ACTIVE_LIMIT - activeGoalSlotCount)
    : 0;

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

  /** 通道 ③：一键 AI 浓缩超长指令至 1500 字内（仅单文本 Skill 显示，完整包不触发）。 */
  const handleCondense = async () => {
    if (isBusy || !trimmedInstructions || activeIsBundle) return;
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

  /** 校验单个待保存项，不合法返回中文错误提示。 */
  const validateSingleEntry = (entry: CandidateEditFields, labelPrefix = ''): string | null => {
    const cleanName = entry.name.trim();
    const cleanDesc = entry.description.trim();
    const cleanInstructions = entry.instructions.trim();
    if (!cleanName) {
      return `${labelPrefix}请填写技能名称（1~60 字）`;
    }
    if (cleanName.length > SKILL_NAME_MAX) {
      return `${labelPrefix}技能名称最多 ${SKILL_NAME_MAX} 字，请精简后再保存`;
    }
    if (cleanDesc.length > SKILL_DESC_MAX) {
      return `${labelPrefix}适用场景说明最多 ${SKILL_DESC_MAX} 字`;
    }
    if (!cleanInstructions) {
      return `${labelPrefix}请填写核心执行指令正文`;
    }
    if (cleanInstructions.length > SKILL_INSTRUCTIONS_MAX) {
      return `${labelPrefix}核心指令正文最多 ${SKILL_INSTRUCTIONS_MAX} 字，请精简后再保存`;
    }
    return null;
  };

  /** 最终确认落盘：支持单 Skill 无损落盘（透传 `bundle_token`）与多 Skill 勾选批量安装。 */
  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) return;

    // 多 Skill 仓库但未勾选任何项
    if (multiCandidates && selectedCandidateIdxs.length === 0) {
      setErrorMessage('请至少勾选 1 个要安装的技能包');
      return;
    }

    // 合并当前正在编辑的表单字段
    const mergedEdits: Record<number, CandidateEditFields> = {
      ...editsByIdx,
      [activeCandidateIdx]: { name, description, instructions },
    };

    // 单项保存分支（含多 Skill 仓库中仅勾选了 1 个的场景）
    if (!multiCandidates || selectedCandidateIdxs.length === 1) {
      const targetIdx = multiCandidates ? selectedCandidateIdxs[0] : 0;
      const targetCand = multiCandidates ? multiCandidates[targetIdx] : null;
      const fields: CandidateEditFields =
        targetIdx === activeCandidateIdx
          ? { name, description, instructions }
          : mergedEdits[targetIdx] ?? {
              name: targetCand ? targetCand.name : name,
              description: targetCand ? targetCand.description : description,
              instructions: targetCand ? targetCand.instructions : instructions,
            };

      const validationErr = validateSingleEntry(fields);
      if (validationErr) {
        if (multiCandidates && targetIdx !== activeCandidateIdx) {
          switchActiveCandidate(targetIdx);
        }
        setErrorMessage(validationErr);
        return;
      }

      const tokenToSend = targetCand ? targetCand.bundle_token : activeBundleToken;
      const sourceRefToSend = targetCand?.subpath
        ? `${draft.source_ref}#${targetCand.subpath}`.slice(0, 300)
        : draft.source_ref.slice(0, 300);

      setSaving(true);
      setErrorMessage(null);
      try {
        const created = await api.createSkill({
          name: fields.name.trim(),
          description: fields.description.trim(),
          instructions: fields.instructions.trim(),
          source_type: draft.source_type,
          source_ref: sourceRefToSend,
          bind_goal_id: effectiveBindGoalId,
          ...(tokenToSend ? { bundle_token: tokenToSend } : {}),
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
      return;
    }

    // 批量安装分支（多 Skill 仓库勾选 ≥ 2 项）
    const orderedIdxs = [...selectedCandidateIdxs].sort((a, b) => a - b);
    const itemsToCreate: Array<{
      idx: number;
      cand: SkillCandidateOut;
      fields: CandidateEditFields;
    }> = [];

    for (const idx of orderedIdxs) {
      const cand = multiCandidates[idx];
      if (!cand) continue;
      const fields = mergedEdits[idx] ?? {
        name: cand.name,
        description: cand.description,
        instructions: cand.instructions,
      };
      const err = validateSingleEntry(fields, `「${cand.name || `子包 #${idx + 1}`}」：`);
      if (err) {
        if (idx !== activeCandidateIdx) {
          switchActiveCandidate(idx);
        }
        setErrorMessage(err);
        return;
      }
      itemsToCreate.push({ idx, cand, fields });
    }

    setSaving(true);
    setErrorMessage(null);
    setBatchProgress({ done: 0, total: itemsToCreate.length });

    const createdList: SkillOut[] = [];
    let boundCount = 0;
    const goalIdToBind = effectiveBindGoalId;
    const maxBindable = goalIdToBind !== null ? remainingGoalSlots : 0;

    try {
      for (let i = 0; i < itemsToCreate.length; i++) {
        const { cand, fields } = itemsToCreate[i];
        const bindThisGoalId =
          goalIdToBind !== null && boundCount < maxBindable ? goalIdToBind : null;
        const sourceRef = cand.subpath
          ? `${draft.source_ref}#${cand.subpath}`.slice(0, 300)
          : draft.source_ref.slice(0, 300);

        const created = await api.createSkill({
          name: fields.name.trim(),
          description: fields.description.trim(),
          instructions: fields.instructions.trim(),
          source_type: draft.source_type,
          source_ref: sourceRef,
          bind_goal_id: bindThisGoalId,
          ...(cand.bundle_token ? { bundle_token: cand.bundle_token } : {}),
        });
        if (!mountedRef.current) return;
        createdList.push(created);
        if (bindThisGoalId !== null) {
          boundCount += 1;
        }
        setBatchProgress({ done: i + 1, total: itemsToCreate.length });
      }

      if (!mountedRef.current) return;
      if (onBatchSaved) {
        onBatchSaved(createdList, boundCount, boundCount > 0 ? goalIdToBind : null);
      } else if (createdList[0]) {
        onSaved(createdList[0], boundCount > 0 ? goalIdToBind : null);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const errMsg = getFriendlyErrorMessage(
        error,
        '批量安装过程中遇到异常，请检查网络或安装凭证后重试',
      );
      if (createdList.length > 0) {
        setErrorMessage(
          `已成功安装前 ${createdList.length} 个技能包，后续安装中断：${errMsg}`,
        );
        if (onBatchSaved) {
          onBatchSaved(createdList, boundCount, boundCount > 0 ? goalIdToBind : null);
        }
      } else {
        setErrorMessage(errMsg);
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
        setBatchProgress(null);
      }
    }
  };

  const sourceLabel = getSkillSourceLabel(draft.source_type);
  const submitButtonLabel = isBatchMode
    ? effectiveBindGoalId !== null
      ? `批量安装 ${selectedCount} 个技能包`
      : `批量保存 ${selectedCount} 个到技能库`
    : effectiveBindGoalId !== null
      ? '确认安装并生效'
      : '保存到本地技能库';

  const canSubmit = isBatchMode
    ? !isBusy && selectedCount > 0
    : !isBusy &&
      selectedCount > 0 &&
      Boolean(name.trim()) &&
      Boolean(trimmedInstructions) &&
      !isOverStorageLimit;

  const cardBody = (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
      {/* ==================== 多 Skill 仓库切换预览与勾选批量安装面板 ==================== */}
      {multiCandidates && (
        <section
          aria-label="多技能包选择列表"
          className="skill-bundle-card flex flex-col gap-2.5 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
              <Layers
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2}
              />
              <span style={{ color: 'var(--text-primary)' }}>
                发现 {multiCandidates.length} 个技能包
              </span>
              <span
                className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                style={{
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--accent)',
                }}
              >
                已选 {selectedCandidateIdxs.length}/{multiCandidates.length}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={isBusy}
                onClick={() =>
                  setSelectedCandidateIdxs(
                    selectedCandidateIdxs.length === multiCandidates.length
                      ? [activeCandidateIdx]
                      : multiCandidates.map((_, idx) => idx),
                  )
                }
                className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--accent)',
                }}
              >
                {selectedCandidateIdxs.length === multiCandidates.length ? '仅选当前' : '全选'}
              </button>
            </div>
          </div>

          <div className="flex max-h-[168px] flex-col gap-1.5 overflow-y-auto pr-0.5">
            {multiCandidates.map((cand, idx) => {
              const isViewing = idx === activeCandidateIdx;
              const isChecked = selectedCandidateIdxs.includes(idx);
              return (
                <div
                  key={`${cand.subpath || cand.name}-${idx}`}
                  className="flex items-center gap-2 px-2.5 py-2 transition-colors"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: isViewing
                      ? 'var(--bg-surface-elevated)'
                      : 'var(--bg-surface)',
                    border: `1px solid ${isViewing ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    boxShadow: isViewing ? 'var(--shadow-xs)' : 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={`勾选安装 ${cand.name}`}
                    disabled={isBusy}
                    checked={isChecked}
                    onChange={() => toggleCandidateSelection(idx)}
                    className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => switchActiveCandidate(idx)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 bg-transparent p-0 text-left disabled:opacity-60"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="truncate text-[length:var(--font-size-xs)] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {editsByIdx[idx]?.name || (isViewing ? name : cand.name) || cand.name}
                        </span>
                        {cand.subpath && (
                          <span
                            className="max-w-[140px] truncate font-[family-name:var(--font-mono)] text-[10px]"
                            style={{ color: 'var(--text-muted)' }}
                            title={cand.subpath}
                          >
                            {cand.subpath}
                          </span>
                        )}
                      </div>
                      <div
                        className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {cand.is_bundle ? (
                          <span className="font-medium" style={{ color: 'var(--accent)' }}>
                            完整包 · {cand.reference_count} 份参考 · {cand.command_count} 命令
                          </span>
                        ) : (
                          <span className="font-[family-name:var(--font-mono)] tabular-nums">
                            {cand.raw_char_count || cand.instructions.length} 字
                          </span>
                        )}
                      </div>
                    </div>

                    <span
                      className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold"
                      style={{
                        backgroundColor: isViewing
                          ? 'var(--accent-soft)'
                          : 'var(--bg-surface-subtle)',
                        color: isViewing ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                    >
                      {isViewing ? '预览中' : '查看'}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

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
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 font-semibold"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            {activeIsBundle ? (
              <Package className="h-3 w-3 shrink-0" strokeWidth={2} />
            ) : (
              <Puzzle className="h-3 w-3 shrink-0" strokeWidth={2} />
            )}
            <span>{activeIsBundle ? `${sourceLabel} · 完整技能包` : sourceLabel}</span>
          </span>

          <span
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 font-medium"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--status-on-soft)',
              color: 'var(--status-on)',
            }}
          >
            <ShieldCheck className="h-3 w-3 shrink-0" strokeWidth={2} />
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

      {/* ==================== 完整 Agent 技能包透明信息卡 ==================== */}
      {activeIsBundle && (
        <section aria-label="完整 Agent 技能包内容概览" className="skill-bundle-card flex flex-col gap-2.5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
              <Package
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2}
              />
              <span style={{ color: 'var(--text-primary)' }}>完整 Agent 技能包</span>
            </div>
            <span
              className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: 'var(--status-on-soft)',
                color: 'var(--status-on)',
              }}
            >
              按需翻阅 · 低耗省流
            </span>
          </div>

          {/* 4 项核心体量指标 */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            <div className="skill-bundle-stat px-2.5 py-2">
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                完整主纲
              </div>
              <div
                className="mt-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {activeRawCharCount || charCount} 字
              </div>
            </div>
            <div className="skill-bundle-stat px-2.5 py-2">
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                参考库
              </div>
              <div
                className="mt-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {activeReferenceFiles.length} 份
              </div>
            </div>
            <div className="skill-bundle-stat px-2.5 py-2">
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                斜杠命令
              </div>
              <div
                className="mt-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold tabular-nums"
                style={{ color: 'var(--text-primary)' }}
              >
                {activeCommands.length} 个
              </div>
            </div>
            <div
              className="skill-bundle-stat px-2.5 py-2"
              title={`整包文本总计 ${activeTotalPackageChars || activeRawCharCount || charCount} 字`}
            >
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                整包总字数
              </div>
              <div
                className="mt-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold tabular-nums"
                style={{ color: 'var(--accent)' }}
              >
                {formatCompactCharCount(
                  activeTotalPackageChars || activeRawCharCount || charCount,
                )}
              </div>
            </div>
          </div>

          <p
            className="m-0 text-[11.5px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            整包无损保存于本机，对话时按需翻阅参考库，不浪费 Token。
          </p>

          {/* 可折叠清单：参考文档 & 斜杠命令 */}
          {(activeReferenceFiles.length > 0 || activeCommands.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {activeReferenceFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowRefsList((prev) => !prev)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: showRefsList
                      ? 'var(--accent-soft)'
                      : 'var(--bg-surface-elevated)',
                    border: `1px solid ${showRefsList ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color: showRefsList ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <BookOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>预览参考库 ({activeReferenceFiles.length})</span>
                  {showRefsList ? (
                    <ChevronUp className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  )}
                </button>
              )}

              {activeCommands.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowCommandsList((prev) => !prev)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: showCommandsList
                      ? 'var(--accent-soft)'
                      : 'var(--bg-surface-elevated)',
                    border: `1px solid ${showCommandsList ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color: showCommandsList ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  <Terminal className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>预览 /斜杠命令 ({activeCommands.length})</span>
                  {showCommandsList ? (
                    <ChevronUp className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  )}
                </button>
              )}
            </div>
          )}

          {/* 展开的参考文档清单 */}
          {showRefsList && activeReferenceFiles.length > 0 && (
            <div
              className="skill-card-enter flex max-h-[168px] flex-col gap-1 overflow-y-auto p-2"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {activeReferenceFiles.map((refItem) => (
                <div
                  key={refItem.path}
                  className="flex flex-col gap-0.5 px-1.5 py-1"
                  style={{
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span
                      className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                      title={refItem.path}
                    >
                      {refItem.path}
                    </span>
                    <span
                      className="shrink-0 font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {refItem.chars} 字
                    </span>
                  </div>
                  {(refItem.hint || refItem.title) && (
                    <span
                      className="text-[10.5px] leading-snug"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {refItem.hint || refItem.title}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 展开的斜杠命令清单 */}
          {showCommandsList && activeCommands.length > 0 && (
            <div
              className="skill-card-enter flex max-h-[156px] flex-col gap-1 overflow-y-auto p-2"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {activeCommands.map((cmd) => (
                <div
                  key={cmd.name}
                  className="flex items-baseline justify-between gap-2 px-1.5 py-1 text-[11px]"
                >
                  <span
                    className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] font-semibold"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                    }}
                  >
                    /{cmd.name}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-right"
                    style={{ color: 'var(--text-secondary)' }}
                    title={cmd.description}
                  >
                    {cmd.description || '快捷工作模式'}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* 安全忽略的脚本柔和告知条 */}
          {activeIgnoredScripts.length > 0 && (
            <div
              className="flex flex-col gap-1.5 px-2.5 py-2 text-[11px]"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--status-on-soft)',
                border: '1px solid var(--status-on-border)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ShieldCheck
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--status-on)' }}
                    strokeWidth={2}
                  />
                  <span>
                    出于本机安全已跳过 {activeIgnoredScripts.length} 个脚本文件（不落盘、不执行）
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setShowIgnoredScripts((prev) => !prev)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap font-semibold"
                  style={{ color: 'var(--status-on)' }}
                >
                  <span>{showIgnoredScripts ? '收起文件名' : '查看文件名'}</span>
                  {showIgnoredScripts ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              </div>
              {showIgnoredScripts && (
                <div className="flex flex-wrap gap-1">
                  {activeIgnoredScripts.map((scriptName) => (
                    <span
                      key={scriptName}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px]"
                      style={{
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <FileCode2 className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                      <span>{scriptName}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 原始文档超 6000 字提醒：完整包说明无损托管，旧单文本保留浓缩提醒 */}
      {activeTruncated &&
        (activeIsBundle ? (
          <div
            className="flex items-start gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Package
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--accent)' }}
              strokeWidth={2}
            />
            <span className="leading-relaxed">
              完整主纲共 {activeRawCharCount || charCount} 字将无损保存至本机技能包目录；下方仅展示前{' '}
              {SKILL_INSTRUCTIONS_MAX} 字摘要预览。
            </span>
          </div>
        ) : (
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
              原文档共 {activeRawCharCount || charCount} 字，已按安全上限截取前{' '}
              {SKILL_INSTRUCTIONS_MAX} 字；强烈建议先点下方「一键 AI 浓缩」提炼为 1500 字内高密度指令。
            </span>
          </div>
        ))}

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
            {activeIsBundle ? '主纲指令预览（SKILL.md）*' : '核心执行指令正文 *'}
          </label>
          <div className="flex items-center gap-2 text-[11px]">
            <span
              className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-medium"
              style={
                isOverStorageLimit
                  ? {
                      backgroundColor: 'var(--status-bad-soft)',
                      color: 'var(--status-bad)',
                    }
                  : activeIsBundle
                    ? {
                        backgroundColor: 'var(--status-on-soft)',
                        color: 'var(--status-on)',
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
              {isOverStorageLimit
                ? charHealth.label
                : activeIsBundle
                  ? '完整包无损托管'
                  : charHealth.label}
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
          rows={activeIsBundle ? 6 : variant === 'modal' ? 9 : 8}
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
            minHeight: activeIsBundle ? '120px' : '150px',
          }}
        />

        {/* 超 2000 字温和提醒 + 一键 AI 浓缩按钮（仅非完整包的单文本 Skill 显示！） */}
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
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-55"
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
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 font-semibold"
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
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap font-semibold underline underline-offset-2"
            >
              <Undo2 className="h-3 w-3" strokeWidth={2} />
              <span>撤销浓缩</span>
            </button>
          </div>
        )}
      </div>

      {/* 目标绑定配置区（专 Skill 专办核心，支持批量安装槽位溢出提示） */}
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
            ) : activeGoalForBind && isBatchMode && selectedCount > remainingGoalSlots ? (
              <p
                className="m-0 text-[11.5px] leading-relaxed"
                style={{ color: 'var(--status-off)' }}
              >
                已勾选 {selectedCount} 个技能包，超出目标《{activeGoalForBind.title}》剩余{' '}
                {remainingGoalSlots} 个激活槽位；确认后前 {remainingGoalSlots}{' '}
                个将自动绑定生效，其余 {selectedCount - remainingGoalSlots} 个存入本地技能库。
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
            <div className="flex flex-col gap-1.5">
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

              {bindToFixedGoal && isBatchMode && selectedCount > remainingGoalSlots && (
                <p
                  className="m-0 pl-6.5 text-[11.5px] leading-relaxed"
                  style={{ color: 'var(--status-off)' }}
                >
                  已勾选 {selectedCount} 个技能包，超出剩余 {remainingGoalSlots} 个激活槽位；前{' '}
                  {remainingGoalSlots} 个将自动绑定当前目标，其余{' '}
                  {selectedCount - remainingGoalSlots} 个存入本地技能库。
                </p>
              )}
            </div>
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
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          {variant === 'inline' && <ArrowLeft className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />}
          <span>{backLabel ?? (variant === 'modal' ? '取消' : '返回重新导入')}</span>
        </button>

        <button
          type="submit"
          disabled={!canSubmit}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          {saving ? (
            <>
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={2.2} />
              <span>
                {batchProgress
                  ? `安装中 (${batchProgress.done}/${batchProgress.total})…`
                  : '保存中…'}
              </span>
            </>
          ) : (
            <>
              <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} />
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
              {activeIsBundle ? (
                <Package className="h-4.5 w-4.5" strokeWidth={2} />
              ) : (
                <ShieldCheck className="h-4.5 w-4.5" strokeWidth={2} />
              )}
            </span>
            <div className="min-w-0">
              <h2
                id="skill-quick-install-title"
                className="m-0 truncate text-[15.5px] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                {multiCandidates
                  ? `多技能仓库安装预览（${multiCandidates.length} 个）`
                  : activeIsBundle
                    ? '完整 Agent 技能包安装预览'
                    : 'Skill 安全安装预览确认'}
              </h2>
              <p
                className="m-0 mt-0.5 truncate text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                {activeIsBundle
                  ? '整包纯文本拉取完成（零脚本执行、按需翻阅参考库省流），确认即可无损落盘'
                  : '纯文本拉取完成（零脚本执行、零大模型 Token 消耗），确认微调后即可生效'}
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
