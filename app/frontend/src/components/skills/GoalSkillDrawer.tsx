/**
 * 共享「目标专属 Skill 管理与安装中心」抽屉（GoalSkillDrawer）。
 *
 * 复用位置：`CopilotChatView`（AI 伴学顶部换装条）与 `GoalsPage` / `TaskActionPanel`（目标页头部操作栏）。
 *
 * 核心结构：
 * 1. 「目标与技能库」视图：
 *    - 上半区：当前目标专享位（最多 2 个激活槽位），支持查看/内联编辑指令、超 2000 字一键「AI 浓缩省流」、一键解绑（不删本体）；
 *    - 下半区：本地技能库（100% 离线可管理），支持一键绑定/解绑当前目标（满 2 个清晰提示上限）、编辑及二次确认删除 Skill 本体；
 * 2. 「添加新 Skill」视图：
 *    - 清晰集成三大通道（本地上传 / Git 命令与 GitHub 链接 / AI 现场定制）与手动编写，统一经由 `SkillPreviewConfirmCard`
 *      安全预览确认（含超长一键浓缩与默认绑定当前目标勾选项）后落盘。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Layers,
  Link2,
  Loader2,
  Package,
  Pencil,
  Plus,
  Puzzle,
  RefreshCw,
  Scissors,
  Settings,
  Sparkles,
  Target,
  Trash2,
  Undo2,
  Unlink,
  X,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import {
  SkillImportPanel,
  type SkillImportChannel,
} from '@/components/skills/SkillImportPanel';
import { SkillPackageBrowser } from '@/components/skills/SkillPackageBrowser';
import { SkillPreviewConfirmCard } from '@/components/skills/SkillPreviewConfirmCard';
import {
  formatCompactCharCount,
  getSkillCharHealth,
  getSkillSourceLabel,
  type SkillDraftData,
} from '@/components/skills/skillUtils';
import {
  SKILL_ACTIVE_LIMIT,
  SKILL_DESC_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NAME_MAX,
  SKILL_NEEDS_CONDENSE_CHARS,
  type GoalOut,
  type GoalSkillOut,
  type SkillOut,
} from '@/types/api';
import '@/components/skills/skills.css';

export type GoalSkillDrawerView = 'manage' | 'import';

export interface GoalSkillDrawerProps {
  /** 抽屉开关 */
  open: boolean;
  /** 当前关联学习目标；为 null 时进入「本地技能库管理」模式（如通用伴学模式打开） */
  goal: GoalOut | null;
  /** 可选：全部可见目标列表，用于在技能库里展示已绑定目标名称 */
  allGoals?: GoalOut[];
  /** 打开时的初始视图：默认 'manage'，点「去装一个」可直达 'import' */
  initialView?: GoalSkillDrawerView;
  /** 打开 'import' 视图时的默认通道 */
  initialChannel?: SkillImportChannel;
  /** 关闭抽屉 */
  onClose: () => void;
  /** 技能库或当前目标绑定关系发生变化后通知父组件刷新徽章 */
  onChanged: () => void;
}

interface InlineEditState {
  skillId: number;
  location: 'active' | 'library';
  name: string;
  description: string;
  instructions: string;
  previousBeforeCondense: {
    name: string;
    description: string;
    instructions: string;
    prevChars: number;
    nextChars: number;
  } | null;
}

export function GoalSkillDrawer({
  open,
  goal,
  allGoals = [],
  initialView = 'manage',
  initialChannel = 'upload',
  onClose,
  onChanged,
}: GoalSkillDrawerProps) {
  const { llmHealth, openSettings, refreshLlmHealth, settingsOpen, showToast } = useApp();
  const { fontScale } = useTheme();

  const [activeView, setActiveView] = useState<GoalSkillDrawerView>(initialView);
  const [importChannel, setImportChannel] = useState<SkillImportChannel>(initialChannel);
  const [pendingDraft, setPendingDraft] = useState<SkillDraftData | null>(null);
  const [importBusy, setImportBusy] = useState<boolean>(false);

  // 数据列表状态
  const [allSkills, setAllSkills] = useState<SkillOut[]>([]);
  const [goalSkills, setGoalSkills] = useState<GoalSkillOut[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // 单项交互状态
  const [expandedSkillId, setExpandedSkillId] = useState<number | null>(null);
  const [browsingBundleKey, setBrowsingBundleKey] = useState<string | null>(null);
  const [editState, setEditState] = useState<InlineEditState | null>(null);
  const [savingEdit, setSavingEdit] = useState<boolean>(false);
  const [condensingSkillId, setCondensingSkillId] = useState<number | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [offlineCondenseSkillId, setOfflineCondenseSkillId] = useState<number | null>(null);

  const [mutatingSkillId, setMutatingSkillId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const reqSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isAnyBusy =
    importBusy || savingEdit || condensingSkillId !== null || mutatingSkillId !== null;

  /** 拉取本地全量技能库与当前目标绑定列表。 */
  const fetchDrawerData = useCallback(async (targetGoalId: number | null) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError(null);

    try {
      const [skillsRes, bindingsRes] = await Promise.all([
        api.getSkills(),
        targetGoalId !== null ? api.getGoalSkills(targetGoalId) : Promise.resolve<GoalSkillOut[]>([]),
      ]);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setAllSkills(skillsRes);
      setGoalSkills(bindingsRes);
    } catch (error) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setLoadError(getFriendlyErrorMessage(error, '加载 Skill 列表失败，请确认本地服务已运行'));
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // 打开或目标切换时初始化视图并拉取最新数据
  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      return;
    }
    setActiveView(initialView);
    setImportChannel(initialChannel);
    setPendingDraft(null);
    setEditState(null);
    setEditError(null);
    setOfflineCondenseSkillId(null);
    setConfirmDeleteId(null);
    setExpandedSkillId(null);
    setBrowsingBundleKey(null);
    void fetchDrawerData(goal?.id ?? null);
  }, [open, goal?.id, initialView, initialChannel, fetchDrawerData]);

  // ESC 快捷键关闭（忙碌态或偏好设置弹窗打开时屏蔽）
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || settingsOpen) return;
      if (event.key === 'Escape') {
        if (isAnyBusy) {
          event.preventDefault();
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, isAnyBusy, onClose, settingsOpen]);

  const activeGoalSkills = useMemo(
    () => goalSkills.filter((item) => item.enabled),
    [goalSkills],
  );
  const boundSkillIdSet = useMemo(
    () => new Set(activeGoalSkills.map((item) => item.skill_id)),
    [activeGoalSkills],
  );
  const isGoalAtLimit = activeGoalSkills.length >= SKILL_ACTIVE_LIMIT;

  const goalTitleMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of allGoals) {
      map.set(g.id, g.title);
    }
    if (goal) {
      map.set(goal.id, goal.title);
    }
    return map;
  }, [allGoals, goal]);

  if (!open) return null;

  /** 一键绑定指定 Skill 到当前目标。 */
  const handleBind = async (skill: SkillOut) => {
    if (!goal || isAnyBusy) return;
    if (isGoalAtLimit) {
      showToast(
        `单个目标最多同时激活 ${SKILL_ACTIVE_LIMIT} 个 Skill，请先解绑其中一个`,
        'warning',
      );
      return;
    }
    setMutatingSkillId(skill.id);
    try {
      await api.bindGoalSkill(goal.id, skill.id);
      if (!mountedRef.current) return;
      showToast(`已将「${skill.name}」装配到目标《${goal.title}》`, 'success');
      await fetchDrawerData(goal.id);
      onChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      showToast(getFriendlyErrorMessage(error, '绑定 Skill 失败，请稍后重试'), 'error');
    } finally {
      if (mountedRef.current) {
        setMutatingSkillId(null);
      }
    }
  };

  /** 一键解绑当前目标的指定 Skill（绝不删除技能本体）。 */
  const handleUnbind = async (skill: SkillOut) => {
    if (!goal || isAnyBusy) return;
    setMutatingSkillId(skill.id);
    try {
      await api.unbindGoalSkill(goal.id, skill.id);
      if (!mountedRef.current) return;
      showToast(`已从目标《${goal.title}》解绑「${skill.name}」（仍保留在本地技能库）`, 'info');
      await fetchDrawerData(goal.id);
      onChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      showToast(getFriendlyErrorMessage(error, '解绑 Skill 失败，请稍后重试'), 'error');
    } finally {
      if (mountedRef.current) {
        setMutatingSkillId(null);
      }
    }
  };

  /** 二次确认后删除本地 Skill 本体（同步清理全部目标绑定）。 */
  const handleConfirmDelete = async (skill: SkillOut) => {
    if (isAnyBusy) return;
    setMutatingSkillId(skill.id);
    try {
      await api.deleteSkill(skill.id);
      if (!mountedRef.current) return;
      setConfirmDeleteId(null);
      if (editState?.skillId === skill.id) {
        setEditState(null);
      }
      showToast(`已删除 Skill「${skill.name}」`, 'info');
      await fetchDrawerData(goal?.id ?? null);
      onChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      showToast(getFriendlyErrorMessage(error, '删除 Skill 失败，请稍后重试'), 'error');
    } finally {
      if (mountedRef.current) {
        setMutatingSkillId(null);
      }
    }
  };

  /** 进入内联编辑态。 */
  const startEditSkill = (skill: SkillOut, location: 'active' | 'library') => {
    if (isAnyBusy) return;
    setConfirmDeleteId(null);
    setBrowsingBundleKey(null);
    setEditError(null);
    setOfflineCondenseSkillId(null);
    setEditState({
      skillId: skill.id,
      location,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      previousBeforeCondense: null,
    });
  };

  /** 保存内联编辑修改。 */
  const handleSaveEdit = async () => {
    if (!editState || isAnyBusy) return;
    const cleanName = editState.name.trim();
    const cleanDesc = editState.description.trim();
    const cleanInst = editState.instructions.trim();

    if (!cleanName) {
      setEditError('请填写技能名称（1~60 字）');
      return;
    }
    if (!cleanInst) {
      setEditError('请填写核心执行指令正文');
      return;
    }
    if (cleanInst.length > SKILL_INSTRUCTIONS_MAX) {
      setEditError(`核心指令正文不能超过 ${SKILL_INSTRUCTIONS_MAX} 字`);
      return;
    }

    setSavingEdit(true);
    setEditError(null);
    try {
      await api.updateSkill(editState.skillId, {
        name: cleanName.slice(0, SKILL_NAME_MAX),
        description: cleanDesc.slice(0, SKILL_DESC_MAX),
        instructions: cleanInst,
      });
      if (!mountedRef.current) return;
      setEditState(null);
      showToast(`已保存 Skill「${cleanName}」的修改`, 'success');
      await fetchDrawerData(goal?.id ?? null);
      onChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      setEditError(getFriendlyErrorMessage(error, '保存修改失败，请检查内容后重试'));
    } finally {
      if (mountedRef.current) {
        setSavingEdit(false);
      }
    }
  };

  /**
   * 对超长 Skill 一键「AI 浓缩省流」：
   * 浓缩结果先填入内联编辑器供用户审阅与一键保存/撤销，避免静默覆盖原稿。
   */
  const handleCondenseExistingSkill = async (
    skill: SkillOut,
    location: 'active' | 'library',
    fromEditState = false,
  ) => {
    if (isAnyBusy) return;
    setEditError(null);
    setOfflineCondenseSkillId(null);

    if (llmHealth?.status === 'off') {
      setOfflineCondenseSkillId(skill.id);
      return;
    }

    const baseName = fromEditState && editState ? editState.name : skill.name;
    const baseDesc = fromEditState && editState ? editState.description : skill.description;
    const baseInst = fromEditState && editState ? editState.instructions : skill.instructions;
    const trimmedInst = baseInst.trim();
    if (!trimmedInst) return;

    setCondensingSkillId(skill.id);
    try {
      const res = await api.aiCondenseSkill({
        raw_text: trimmedInst,
        name: baseName.trim(),
      });
      if (!mountedRef.current) return;

      const nextInst = res.instructions.trim();
      setEditState({
        skillId: skill.id,
        location,
        name: res.name.trim() || baseName,
        description: res.description.trim() || baseDesc,
        instructions: nextInst,
        previousBeforeCondense: {
          name: baseName,
          description: baseDesc,
          instructions: baseInst,
          prevChars: trimmedInst.length,
          nextChars: nextInst.length,
        },
      });
      showToast(
        `已完成 AI 浓缩（${trimmedInst.length} 字 → ${nextInst.length} 字），核对后点击「保存修改」即可生效`,
        'success',
      );
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 400) {
        setOfflineCondenseSkillId(skill.id);
      } else {
        showToast(getFriendlyErrorMessage(error, 'AI 浓缩暂时失败，请稍后重试'), 'error');
      }
    } finally {
      if (mountedRef.current) {
        setCondensingSkillId(null);
      }
      void refreshLlmHealth();
    }
  };

  /** 新导入/定制草案确认保存后的回调。 */
  const handleDraftSaved = async (created: SkillOut, boundGoalId: number | null) => {
    setPendingDraft(null);
    setActiveView('manage');
    if (boundGoalId !== null && goal && boundGoalId === goal.id) {
      showToast(`已安装「${created.name}」并立即生效于目标《${goal.title}》`, 'success');
    } else {
      showToast(`已将「${created.name}」保存到本地技能库`, 'success');
    }
    await fetchDrawerData(goal?.id ?? null);
    onChanged();
  };

  /** 多 Skill 仓库批量安装完成回调。 */
  const handleBatchDraftSaved = async (
    createdList: SkillOut[],
    boundCount: number,
    boundGoalId: number | null,
  ) => {
    setPendingDraft(null);
    setActiveView('manage');
    const total = createdList.length;
    if (boundCount > 0 && goal && boundGoalId === goal.id) {
      const remainder = total - boundCount;
      if (remainder > 0) {
        showToast(
          `已批量安装 ${total} 个技能包（前 ${boundCount} 个已绑定至目标《${goal.title}》，其余 ${remainder} 个已存入本地技能库）`,
          'success',
        );
      } else {
        showToast(
          `已批量安装 ${total} 个技能包并绑定至目标《${goal.title}》`,
          'success',
        );
      }
    } else {
      showToast(`已批量保存 ${total} 个技能包到本地技能库`, 'success');
    }
    await fetchDrawerData(goal?.id ?? null);
    onChanged();
  };

  /** 渲染可复用的内联编辑器（用于已激活槽位卡片与本地技能库卡片）。 */
  const renderInlineEditor = (skill: SkillOut, location: 'active' | 'library') => {
    if (!editState || editState.skillId !== skill.id || editState.location !== location) return null;
    const count = editState.instructions.trim().length;
    const health = getSkillCharHealth(count);
    const showCondenseBtn = !skill.is_bundle && count > SKILL_NEEDS_CONDENSE_CHARS;
    const isCondensingThis = condensingSkillId === skill.id;

    return (
      <div
        className="skill-card-enter mt-3 flex flex-col gap-2.5 pt-3"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        {editState.previousBeforeCondense && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-[11.5px]"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--status-on-soft)',
              border: '1px solid var(--status-on-border)',
              color: 'var(--status-on)',
            }}
          >
            <span>
              已 AI 浓缩省流：{editState.previousBeforeCondense.prevChars} 字 →{' '}
              {editState.previousBeforeCondense.nextChars} 字（点击下方保存生效）
            </span>
            <button
              type="button"
              disabled={isAnyBusy}
              onClick={() => {
                const snap = editState.previousBeforeCondense;
                if (!snap) return;
                setEditState({
                  skillId: skill.id,
                  location,
                  name: snap.name,
                  description: snap.description,
                  instructions: snap.instructions,
                  previousBeforeCondense: null,
                });
              }}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap font-semibold underline underline-offset-2"
            >
              <Undo2 className="h-3 w-3" />
              <span>撤销</span>
            </button>
          </div>
        )}

        <input
          type="text"
          maxLength={SKILL_NAME_MAX}
          disabled={isAnyBusy}
          value={editState.name}
          onChange={(e) => setEditState({ ...editState, name: e.target.value })}
          placeholder="技能名称"
          aria-label="编辑技能名称"
          className="skill-input-ring w-full px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold"
          style={{
            borderRadius: 'var(--radius-xs)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            color: 'var(--text-primary)',
          }}
        />

        <input
          type="text"
          maxLength={SKILL_DESC_MAX}
          disabled={isAnyBusy}
          value={editState.description}
          onChange={(e) => setEditState({ ...editState, description: e.target.value })}
          placeholder="一句话适用场景（可选）"
          aria-label="编辑适用场景"
          className="skill-input-ring w-full px-2.5 py-1.5 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-xs)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            color: 'var(--text-primary)',
          }}
        />

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px]">
            <span style={{ color: 'var(--text-muted)' }}>核心指令正文</span>
            <div className="flex items-center gap-2">
              <span
                style={{
                  color:
                    health.tone === 'over'
                      ? 'var(--status-bad)'
                      : health.tone === 'warn'
                        ? 'var(--status-off)'
                        : 'var(--status-on)',
                }}
              >
                {health.label}
              </span>
              <span
                className="font-[family-name:var(--font-mono)] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {count} / {SKILL_INSTRUCTIONS_MAX}
              </span>
            </div>
          </div>
          <textarea
            rows={6}
            disabled={isAnyBusy}
            value={editState.instructions}
            onChange={(e) => setEditState({ ...editState, instructions: e.target.value })}
            aria-label="编辑核心指令正文"
            className="skill-input-ring w-full resize-y px-2.5 py-2 text-[length:var(--font-size-xs)] leading-relaxed"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          />
        </div>

        {editError && (
          <p className="m-0 text-[11.5px]" style={{ color: 'var(--status-bad)' }}>
            {editError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {showCondenseBtn && (
              <button
                type="button"
                disabled={isAnyBusy}
                onClick={() => void handleCondenseExistingSkill(skill, location, true)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11.5px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--status-off-soft)',
                  border: '1px solid var(--status-off-border)',
                  color: 'var(--status-off)',
                }}
              >
                {isCondensingThis ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                <span>AI 浓缩省流</span>
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={isAnyBusy}
              onClick={() => {
                setEditState(null);
                setEditError(null);
              }}
              className="shrink-0 cursor-pointer whitespace-nowrap px-2.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-xs)',
                color: 'var(--text-secondary)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={isAnyBusy || !editState.name.trim() || !editState.instructions.trim()}
              onClick={() => void handleSaveEdit()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-3 py-1 text-[11.5px] font-semibold transition-all hover:brightness-105 disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
              }}
            >
              {savingEdit ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Check className="h-3 w-3" strokeWidth={2.4} />
              )}
              <span>保存修改</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  /** 渲染离线点击浓缩时的单卡片轻量引导条。 */
  const renderOfflineCondenseBanner = (skillId: number) => {
    if (offlineCondenseSkillId !== skillId) return null;
    return (
      <div
        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px]"
        style={{
          borderRadius: 'var(--radius-xs)',
          backgroundColor: 'var(--warm-wood-soft)',
          border: '1px solid var(--border-default)',
          color: 'var(--text-primary)',
        }}
      >
        <span>当前未配置大模型，无法自动浓缩；你可以手动编辑精简，或前往配置模型。</span>
        <button
          type="button"
          onClick={() => openSettings('llm')}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 font-semibold"
          style={{
            borderRadius: 'var(--radius-xs)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            color: 'var(--accent)',
          }}
        >
          <Settings className="h-3 w-3" />
          <span>去配置模型</span>
        </button>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-[46] flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={goal ? `目标《${goal.title}》专属 Skill 管理中心` : '本地 AI 技能库管理中心'}
    >
      {/* 半透明遮罩 */}
      <div
        className="skill-backdrop-enter absolute inset-0"
        style={{ backgroundColor: 'var(--bg-overlay)' }}
        onClick={() => {
          if (!isAnyBusy) onClose();
        }}
        aria-hidden="true"
      />

      {/* 右侧滑出管理抽屉 */}
      <aside
        className={`skill-drawer-enter relative z-10 flex h-full w-full flex-col overflow-hidden ${
          fontScale === 'large' ? 'max-w-[600px]' : 'max-w-[560px]'
        }`}
        style={{
          backgroundColor: 'var(--bg-surface-elevated)',
          borderLeft: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        {/* 抽屉顶栏 */}
        <header
          className="shrink-0 space-y-3 px-5 py-4"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="flex h-7 w-7 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  <Puzzle className="h-4 w-4" strokeWidth={2} />
                </span>
                <h2
                  className="m-0 text-[16px] font-semibold tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {goal ? '目标专属 Skill 管理' : '本地技能库管理'}
                </h2>
                {goal && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-semibold"
                    style={{
                      backgroundColor:
                        activeGoalSkills.length > 0
                          ? 'var(--accent-soft)'
                          : 'var(--bg-surface-subtle)',
                      border: `1px solid ${activeGoalSkills.length > 0 ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                      color: activeGoalSkills.length > 0 ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    已激活 {activeGoalSkills.length} / {SKILL_ACTIVE_LIMIT}
                  </span>
                )}
              </div>

              {goal ? (
                <div className="mt-1.5 flex items-center gap-1.5 text-[length:var(--font-size-xs)]">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: goal.color || 'var(--accent)' }}
                    aria-hidden="true"
                  />
                  <span
                    className="truncate font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                    title={goal.title}
                  >
                    当前目标：{goal.title}
                  </span>
                </div>
              ) : (
                <p
                  className="m-0 mt-1 text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  共 {allSkills.length} 个本地技能 · 选中具体目标后按「专 Skill 专办」自动换装
                </p>
              )}
            </div>

            <button
              type="button"
              disabled={isAnyBusy}
              onClick={onClose}
              aria-label="关闭 Skill 管理抽屉"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
              style={{
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-secondary)',
              }}
            >
              <X className="h-4.5 w-4.5" strokeWidth={2} />
            </button>
          </div>

          {/* 顶部两视图切换条：当前配置与技能库 / 添加新 Skill */}
          <div
            role="tablist"
            aria-label="Skill 中心视图切换"
            className="grid grid-cols-2 gap-1 p-1"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'manage'}
              disabled={isAnyBusy}
              onClick={() => {
                setActiveView('manage');
                setPendingDraft(null);
              }}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor:
                  activeView === 'manage' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: activeView === 'manage' ? 'var(--text-primary)' : 'var(--text-secondary)',
                boxShadow: activeView === 'manage' ? 'var(--shadow-xs)' : 'none',
              }}
            >
              <Layers className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>{goal ? '目标专享与技能库' : '本地技能库'}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'import'}
              disabled={isAnyBusy}
              onClick={() => setActiveView('import')}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor:
                  activeView === 'import' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: activeView === 'import' ? 'var(--text-primary)' : 'var(--text-secondary)',
                boxShadow: activeView === 'import' ? 'var(--shadow-xs)' : 'none',
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
              <span>添加新 Skill</span>
            </button>
          </div>
        </header>

        {/* 抽屉主滚动区 */}
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-5">
          {activeView === 'import' ? (
            pendingDraft ? (
              <SkillPreviewConfirmCard
                variant="inline"
                draft={pendingDraft}
                targetGoal={goal}
                targetGoalActiveCount={activeGoalSkills.length}
                onBack={() => setPendingDraft(null)}
                onSaved={(created, boundId) => void handleDraftSaved(created, boundId)}
                onBatchSaved={(list, boundCount, boundId) =>
                  void handleBatchDraftSaved(list, boundCount, boundId)
                }
                onBusyChange={setImportBusy}
              />
            ) : (
              <SkillImportPanel
                goal={goal}
                initialChannel={importChannel}
                onDraftReady={(draft) => setPendingDraft(draft)}
                onBusyChange={setImportBusy}
              />
            )
          ) : (
            <>
              {/* 加载错误条 */}
              {loadError && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-bad-soft)',
                    border: '1px solid var(--status-bad-border)',
                    color: 'var(--status-bad)',
                  }}
                >
                  <span className="inline-flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{loadError}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void fetchDrawerData(goal?.id ?? null)}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-semibold underline underline-offset-2"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重试</span>
                  </button>
                </div>
              )}

              {/* ==================== 上半区：当前目标专享位（0~2 槽位） ==================== */}
              {goal && (
                <section aria-label="当前目标专享位" className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3
                        className="m-0 inline-flex items-center gap-1.5 text-[length:var(--font-size-sm)] font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <Target
                          className="h-3.5 w-3.5"
                          style={{ color: 'var(--accent)' }}
                          strokeWidth={2}
                        />
                        <span>当前目标专享位</span>
                      </h3>
                      {/* 双槽位可视化指示点 */}
                      <span className="inline-flex items-center gap-1" aria-hidden="true">
                        {[0, 1].map((slotIdx) => (
                          <span
                            key={slotIdx}
                            className="h-2 w-2 rounded-full transition-colors"
                            style={{
                              backgroundColor:
                                slotIdx < activeGoalSkills.length
                                  ? 'var(--accent)'
                                  : 'var(--border-default)',
                            }}
                          />
                        ))}
                      </span>
                    </div>
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      上限 {SKILL_ACTIVE_LIMIT} 个 · 切目标自动换装
                    </span>
                  </div>

                  {loading && activeGoalSkills.length === 0 ? (
                    <div className="space-y-2">
                      <div
                        className="h-20 animate-pulse"
                        style={{
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                        }}
                      />
                    </div>
                  ) : activeGoalSkills.length === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-2 px-4 py-6 text-center"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--bg-surface-subtle)',
                        border: '1px dashed var(--border-default)',
                      }}
                    >
                      <p
                        className="m-0 text-[length:var(--font-size-xs)] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        目标《{goal.title}》尚未绑定专属 Skill
                      </p>
                      <p
                        className="m-0 max-w-[360px] text-[11.5px] leading-relaxed"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        绑定后，本目标下的 AI 伴学、30 秒拆计划与费曼验收将自动启用专属方法论，切换到其他目标时自动卸载。
                      </p>
                      <button
                        type="button"
                        onClick={() => setActiveView('import')}
                        className="mt-1 inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          color: 'var(--accent)',
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
                        <span>去上传 / Git 拉取 / AI 定制</span>
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {activeGoalSkills.map(({ skill }) => {
                        const isEditing =
                          editState?.skillId === skill.id && editState.location === 'active';
                        const isExpanded = expandedSkillId === skill.id;
                        const bundleKey = `active-${skill.id}`;
                        const isBrowsingBundle = browsingBundleKey === bundleKey;
                        const isMutating = mutatingSkillId === skill.id;
                        const isCondensing = condensingSkillId === skill.id;

                        return (
                          <article
                            key={skill.id}
                            className="p-3.5"
                            style={{
                              borderRadius: 'var(--radius-md)',
                              backgroundColor:
                                'color-mix(in srgb, var(--accent-soft) 28%, var(--bg-surface))',
                              border: '1px solid var(--accent-border)',
                              boxShadow: 'var(--shadow-xs)',
                            }}
                          >
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: 'var(--status-on)' }}
                                    aria-hidden="true"
                                  />
                                  <h4
                                    className="m-0 truncate text-[length:var(--font-size-sm)] font-semibold"
                                    style={{ color: 'var(--text-primary)' }}
                                  >
                                    {skill.name}
                                  </h4>
                                  <span
                                    className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                                    style={{
                                      backgroundColor: 'var(--bg-surface)',
                                      border: '1px solid var(--border-subtle)',
                                      color: 'var(--text-secondary)',
                                    }}
                                  >
                                    {getSkillSourceLabel(skill.source_type)}
                                  </span>
                                  {skill.is_bundle ? (
                                    <span
                                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                                      style={{
                                        backgroundColor: 'var(--accent-soft)',
                                        border: '1px solid var(--accent-border)',
                                        color: 'var(--accent)',
                                      }}
                                      title={`整包共 ${skill.total_package_chars || skill.char_count} 字`}
                                    >
                                      <Package className="h-3 w-3 shrink-0" strokeWidth={2} />
                                      <span>
                                        完整包 · {skill.reference_count} 份参考 · {skill.command_count} 命令
                                      </span>
                                    </span>
                                  ) : (
                                    <span
                                      className="font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                                      style={{
                                        color: skill.needs_condense
                                          ? 'var(--status-off)'
                                          : 'var(--text-muted)',
                                      }}
                                    >
                                      {skill.char_count} 字
                                    </span>
                                  )}
                                </div>

                                {skill.description && (
                                  <p
                                    className="m-0 mt-1 text-[length:var(--font-size-xs)] leading-snug"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    {skill.description}
                                  </p>
                                )}
                              </div>

                              <button
                                type="button"
                                disabled={isAnyBusy}
                                onClick={() => void handleUnbind(skill)}
                                title="仅从当前目标解绑，保留在本地技能库"
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                style={{
                                  borderRadius: 'var(--radius-xs)',
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {isMutating ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Unlink className="h-3 w-3" strokeWidth={2} />
                                )}
                                <span>解绑</span>
                              </button>
                            </div>

                            {/* 操作行（完整包提供「查看资料包」；单文本保持「查看指令」与浓缩提示） */}
                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {skill.is_bundle ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditState(null);
                                      setBrowsingBundleKey((prev) =>
                                        prev === bundleKey ? null : bundleKey,
                                      );
                                    }}
                                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                                    style={{
                                      borderRadius: 'var(--radius-xs)',
                                      backgroundColor: isBrowsingBundle
                                        ? 'var(--accent-soft)'
                                        : 'var(--bg-surface)',
                                      border: `1px solid ${isBrowsingBundle ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                                      color: isBrowsingBundle
                                        ? 'var(--accent)'
                                        : 'var(--text-primary)',
                                    }}
                                  >
                                    <FolderOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
                                    <span>{isBrowsingBundle ? '收起资料包' : '查看资料包'}</span>
                                    {isBrowsingBundle ? (
                                      <ChevronUp className="h-3 w-3 shrink-0" />
                                    ) : (
                                      <ChevronDown className="h-3 w-3 shrink-0" />
                                    )}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedSkillId((prev) =>
                                        prev === skill.id ? null : skill.id,
                                      )
                                    }
                                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                                    style={{
                                      borderRadius: 'var(--radius-xs)',
                                      color: 'var(--text-secondary)',
                                    }}
                                  >
                                    {isExpanded ? (
                                      <ChevronUp className="h-3 w-3 shrink-0" />
                                    ) : (
                                      <ChevronDown className="h-3 w-3 shrink-0" />
                                    )}
                                    <span>{isExpanded ? '收起指令' : '查看指令'}</span>
                                  </button>
                                )}

                                <button
                                  type="button"
                                  disabled={isAnyBusy}
                                  onClick={() =>
                                    isEditing
                                      ? setEditState(null)
                                      : startEditSkill(skill, 'active')
                                  }
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  <Pencil className="h-3 w-3 shrink-0" strokeWidth={2} />
                                  <span>{isEditing ? '收起编辑' : '编辑'}</span>
                                </button>
                              </div>

                              {skill.is_bundle ? (
                                <span
                                  className="shrink-0 whitespace-nowrap font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  整包 {formatCompactCharCount(skill.total_package_chars || skill.char_count)}
                                </span>
                              ) : skill.needs_condense && !isEditing ? (
                                <button
                                  type="button"
                                  disabled={isAnyBusy}
                                  onClick={() =>
                                    void handleCondenseExistingSkill(skill, 'active', false)
                                  }
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold transition-all hover:brightness-105 disabled:opacity-50"
                                  style={{
                                    borderRadius: 'var(--radius-pill)',
                                    backgroundColor: 'var(--status-off-soft)',
                                    border: '1px solid var(--status-off-border)',
                                    color: 'var(--status-off)',
                                  }}
                                >
                                  {isCondensing ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Scissors className="h-3 w-3" strokeWidth={2} />
                                  )}
                                  <span>超 2000 字 · AI 浓缩省流</span>
                                </button>
                              ) : null}
                            </div>

                            {renderOfflineCondenseBanner(skill.id)}

                            {/* 完整包展开只读资料浏览器 */}
                            {skill.is_bundle && isBrowsingBundle && !isEditing && (
                              <SkillPackageBrowser
                                skillId={skill.id}
                                skillName={skill.name}
                                fallbackTotalChars={skill.total_package_chars}
                              />
                            )}

                            {/* 单文本展开的纯文本指令预览 */}
                            {!skill.is_bundle && isExpanded && !isEditing && (
                              <pre
                                data-selectable="true"
                                className="m-0 mt-2.5 max-h-[180px] overflow-y-auto whitespace-pre-wrap break-words p-2.5 text-[11.5px] leading-relaxed"
                                style={{
                                  borderRadius: 'var(--radius-xs)',
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                  fontFamily: 'var(--font-sans)',
                                }}
                              >
                                {skill.instructions}
                              </pre>
                            )}

                            {renderInlineEditor(skill, 'active')}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* ==================== 下半区：本地技能库（选用 / 编辑 / 删除） ==================== */}
              <section aria-label="本地技能库" className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3
                      className="m-0 text-[length:var(--font-size-sm)] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {goal ? '从本地技能库选用' : '全部本地 Skill'}
                    </h3>
                    <span
                      className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] tabular-nums"
                      style={{
                        backgroundColor: 'var(--bg-surface-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {allSkills.length}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={isAnyBusy}
                    onClick={() => setActiveView('import')}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[length:var(--font-size-xs)] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      color: 'var(--accent)',
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
                    <span>添加新 Skill</span>
                  </button>
                </div>

                {goal && isGoalAtLimit && (
                  <div
                    className="px-3 py-2 text-[11.5px]"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--status-off-soft)',
                      border: '1px solid var(--status-off-border)',
                      color: 'var(--status-off)',
                    }}
                  >
                    当前目标已激活 {SKILL_ACTIVE_LIMIT} 个 Skill（达上限）；如需换装其他技能，请先在上方解绑其中一个。
                  </div>
                )}

                {loading && allSkills.length === 0 ? (
                  <div className="space-y-2.5">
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
                ) : allSkills.length === 0 ? (
                  <div
                    className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px dashed var(--border-default)',
                    }}
                  >
                    <Puzzle
                      className="h-6 w-6"
                      style={{ color: 'var(--text-muted)' }}
                      strokeWidth={1.7}
                    />
                    <p
                      className="m-0 text-[length:var(--font-size-sm)] font-medium"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      本地技能库还是空的
                    </p>
                    <p
                      className="m-0 max-w-[320px] text-[length:var(--font-size-xs)] leading-relaxed"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      支持上传本地 Markdown/ZIP、直接粘贴 GitHub 链接，或让 AI 现场为你量身定制。
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveView('import')}
                      className="mt-1 inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--accent)',
                        color: 'var(--text-on-accent)',
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
                      <span>导入或定制第一个 Skill</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {allSkills.map((skill) => {
                      const isBoundToCurrent = boundSkillIdSet.has(skill.id);
                      const isEditing =
                        editState?.skillId === skill.id && editState.location === 'library';
                      const isDeletingConfirm = confirmDeleteId === skill.id;
                      const isMutating = mutatingSkillId === skill.id;
                      const isCondensing = condensingSkillId === skill.id;
                      const isExpanded = expandedSkillId === skill.id;
                      const bundleKey = `library-${skill.id}`;
                      const isBrowsingBundle = browsingBundleKey === bundleKey;

                      const boundGoalNames = skill.bound_goal_ids
                        .map((id) => goalTitleMap.get(id))
                        .filter((title): title is string => Boolean(title));

                      return (
                        <article
                          key={skill.id}
                          className="p-3.5 transition-colors"
                          style={{
                            borderRadius: 'var(--radius-md)',
                            backgroundColor: 'var(--bg-surface)',
                            border: `1px solid ${isBoundToCurrent ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                            boxShadow: 'var(--shadow-xs)',
                          }}
                        >
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <h4
                                  className="m-0 truncate text-[length:var(--font-size-sm)] font-semibold"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {skill.name}
                                </h4>
                                <span
                                  className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px]"
                                  style={{
                                    backgroundColor: 'var(--bg-surface-subtle)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {getSkillSourceLabel(skill.source_type)}
                                </span>
                                {skill.is_bundle ? (
                                  <span
                                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                                    style={{
                                      backgroundColor: 'var(--accent-soft)',
                                      border: '1px solid var(--accent-border)',
                                      color: 'var(--accent)',
                                    }}
                                    title={`整包共 ${skill.total_package_chars || skill.char_count} 字`}
                                  >
                                    <Package className="h-3 w-3 shrink-0" strokeWidth={2} />
                                    <span>
                                      完整包 · {skill.reference_count} 份参考 · {skill.command_count} 命令
                                    </span>
                                  </span>
                                ) : (
                                  <>
                                    <span
                                      className="font-[family-name:var(--font-mono)] text-[10.5px] tabular-nums"
                                      style={{
                                        color: skill.needs_condense
                                          ? 'var(--status-off)'
                                          : 'var(--text-muted)',
                                      }}
                                    >
                                      {skill.char_count} 字
                                    </span>
                                    {skill.needs_condense && (
                                      <span
                                        className="shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                        style={{
                                          backgroundColor: 'var(--status-off-soft)',
                                          color: 'var(--status-off)',
                                        }}
                                      >
                                        可浓缩
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>

                              {skill.description && (
                                <p
                                  className="m-0 mt-1 text-[length:var(--font-size-xs)] leading-snug"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {skill.description}
                                </p>
                              )}

                              {skill.bound_goal_ids.length > 0 && (
                                <div
                                  className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  <span>已绑定：</span>
                                  {boundGoalNames.length > 0 ? (
                                    <span className="truncate">
                                      {boundGoalNames.join('、')}
                                    </span>
                                  ) : (
                                    <span>{skill.bound_goal_ids.length} 个学习目标</span>
                                  )}
                                </div>
                              )}
                            </div>

                            {/* 右侧绑定 / 解绑主动作 */}
                            {goal && (
                              <div className="shrink-0">
                                {isBoundToCurrent ? (
                                  <button
                                    type="button"
                                    disabled={isAnyBusy}
                                    onClick={() => void handleUnbind(skill)}
                                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1.5 text-[11.5px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                    style={{
                                      borderRadius: 'var(--radius-sm)',
                                      backgroundColor: 'var(--status-on-soft)',
                                      border: '1px solid var(--status-on-border)',
                                      color: 'var(--status-on)',
                                    }}
                                    title="点击从当前目标解绑"
                                  >
                                    {isMutating ? (
                                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                    ) : (
                                      <Check className="h-3 w-3 shrink-0" strokeWidth={2.5} />
                                    )}
                                    <span>已装配</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isAnyBusy || isGoalAtLimit}
                                    onClick={() => void handleBind(skill)}
                                    title={
                                      isGoalAtLimit
                                        ? `当前目标已满 ${SKILL_ACTIVE_LIMIT} 个上限，请先解绑一个`
                                        : `绑定到目标《${goal.title}》`
                                    }
                                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1.5 text-[11.5px] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
                                    style={{
                                      borderRadius: 'var(--radius-sm)',
                                      backgroundColor: 'var(--accent-soft)',
                                      border: '1px solid var(--accent-border)',
                                      color: 'var(--accent)',
                                    }}
                                  >
                                    {isMutating ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <Link2 className="h-3 w-3" strokeWidth={2} />
                                    )}
                                    <span>绑定</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>

                          {/* 卡片底部次操作行：查看资料包或预览 / 编辑 / 浓缩 / 删除 */}
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1">
                              {skill.is_bundle ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditState(null);
                                    setBrowsingBundleKey((prev) =>
                                      prev === bundleKey ? null : bundleKey,
                                    );
                                  }}
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    backgroundColor: isBrowsingBundle
                                      ? 'var(--accent-soft)'
                                      : 'var(--bg-surface-subtle)',
                                    border: `1px solid ${isBrowsingBundle ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                                    color: isBrowsingBundle
                                      ? 'var(--accent)'
                                      : 'var(--text-primary)',
                                  }}
                                >
                                  <FolderOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
                                  <span>{isBrowsingBundle ? '收起资料包' : '查看资料包'}</span>
                                  {isBrowsingBundle ? (
                                    <ChevronUp className="h-3 w-3 shrink-0" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3 shrink-0" />
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedSkillId((prev) =>
                                      prev === skill.id ? null : skill.id,
                                    )
                                  }
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {isExpanded ? (
                                    <ChevronUp className="h-3 w-3 shrink-0" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3 shrink-0" />
                                  )}
                                  <span>{isExpanded ? '收起正文' : '预览'}</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={isAnyBusy}
                                onClick={() =>
                                  isEditing
                                    ? setEditState(null)
                                    : startEditSkill(skill, 'library')
                                }
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                style={{
                                  borderRadius: 'var(--radius-xs)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                <Pencil className="h-3 w-3 shrink-0" strokeWidth={1.9} />
                                <span>{isEditing ? '收起编辑' : '编辑'}</span>
                              </button>

                              {!skill.is_bundle && skill.needs_condense && !isEditing && (
                                <button
                                  type="button"
                                  disabled={isAnyBusy}
                                  onClick={() =>
                                    void handleCondenseExistingSkill(skill, 'library', false)
                                  }
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    color: 'var(--status-off)',
                                  }}
                                >
                                  {isCondensing ? (
                                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                  ) : (
                                    <Scissors className="h-3 w-3 shrink-0" />
                                  )}
                                  <span>AI 浓缩</span>
                                </button>
                              )}
                            </div>

                            <button
                              type="button"
                              disabled={isAnyBusy}
                              onClick={() =>
                                setConfirmDeleteId((prev) =>
                                  prev === skill.id ? null : skill.id,
                                )
                              }
                              aria-label={`删除 Skill ${skill.name}`}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                color: isDeletingConfirm
                                  ? 'var(--status-bad)'
                                  : 'var(--text-muted)',
                              }}
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.9} />
                              <span>删除</span>
                            </button>
                          </div>

                          {renderOfflineCondenseBanner(skill.id)}

                          {/* 二次确认删除条（严禁浏览器原生 confirm） */}
                          {isDeletingConfirm && (
                            <div
                              className="skill-card-enter mt-2.5 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px]"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--status-bad-soft)',
                                border: '1px solid var(--status-bad-border)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              <span className="leading-snug">
                                确定永久删除「<strong>{skill.name}</strong>」？将同步从全部目标解绑
                                {skill.is_bundle ? '并清理本机资料包文件' : ''}。
                              </span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isAnyBusy}
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-1 font-medium"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    backgroundColor: 'var(--bg-surface)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  disabled={isAnyBusy}
                                  onClick={() => void handleConfirmDelete(skill)}
                                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 font-semibold"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    backgroundColor: 'var(--status-bad)',
                                    color: 'var(--text-on-accent)',
                                  }}
                                >
                                  {isMutating && <Loader2 className="h-3 w-3 animate-spin" />}
                                  <span>确认删除</span>
                                </button>
                              </div>
                            </div>
                          )}

                          {/* 完整包展开只读资料浏览器 */}
                          {skill.is_bundle && isBrowsingBundle && !isEditing && (
                            <SkillPackageBrowser
                              skillId={skill.id}
                              skillName={skill.name}
                              fallbackTotalChars={skill.total_package_chars}
                            />
                          )}

                          {/* 单文本展开的正文只读预览 */}
                          {!skill.is_bundle && isExpanded && !isEditing && (
                            <pre
                              data-selectable="true"
                              className="m-0 mt-2.5 max-h-[180px] overflow-y-auto whitespace-pre-wrap break-words p-2.5 text-[11.5px] leading-relaxed"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--bg-surface-subtle)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-secondary)',
                                fontFamily: 'var(--font-sans)',
                              }}
                            >
                              {skill.instructions}
                            </pre>
                          )}

                          {renderInlineEditor(skill, 'library')}
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
