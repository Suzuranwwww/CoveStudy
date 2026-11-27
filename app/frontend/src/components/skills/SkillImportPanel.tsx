/**
 * 「添加新 Skill · 三大通道 + 手动编写」统一导入面板（SkillImportPanel）。
 *
 * 通道划分：
 * 1. 通道 ① 本地上传：拖拽或点选 `.md/.txt/.json/.zip`（纯文本安全读取，绝不执行脚本，上限 5MB）；
 * 2. 通道 ② Git 命令 / GitHub 链接：支持 `git clone ...`、`github:owner/repo`、仓库/文件链接或公开 `.md` 直链；
 * 3. 通道 ③ AI 现场定制：输入一句话需求（自动参考当前目标背景）生成高密度专家指令草案，离线未配置模型时温和提示且绝不阻塞通道 ①、② 与手动编写；
 * 4. 手动编写：与 AI 定制清晰区分，支持空白起步或套用轻量学习方法论骨架直接进入编辑器。
 */

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  FileText,
  GitBranch,
  Loader2,
  PenLine,
  Settings,
  ShieldCheck,
  Sparkles,
  Upload,
  WifiOff,
  X,
} from 'lucide-react';
import { ApiError, api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  validateSkillUploadFile,
  type SkillDraftData,
} from '@/components/skills/skillUtils';
import type { GoalOut } from '@/types/api';
import '@/components/skills/skills.css';

export type SkillImportChannel = 'upload' | 'git' | 'ai' | 'manual';

export interface SkillImportPanelProps {
  /** 当前关联目标（通用模式下为 null） */
  goal: GoalOut | null;
  /** 默认激活通道 */
  initialChannel?: SkillImportChannel;
  /** 通道解析/生成完成后吐出统一草案，交由预览确认卡收口 */
  onDraftReady: (draft: SkillDraftData) => void;
  /** 通知父容器是否正在拉取/解析/生成（用于拦截 ESC 防误关） */
  onBusyChange?: (busy: boolean) => void;
}

const AI_REQUIREMENT_EXAMPLES = [
  {
    label: '行测与申论纠偏',
    text: '帮我做一个考公资料分析速算与申论踩点给分专家，每次先让我报思路再纠偏',
  },
  {
    label: '代码原理深挖',
    text: '扮演严格但友好的系统编程导师，先用生活类比讲原理，再给一个 15 分钟可验证的小练习',
  },
  {
    label: '语言输出打磨',
    text: '作为英语口语与写作纠偏教练，指出中式表达问题并给出 2 组更地道的高分替换',
  },
] as const;

const MANUAL_SKELETONS = [
  {
    title: '空白指令从零编写',
    desc: '完全自定义名称、适用场景与核心执行指令',
    draft: {
      name: '',
      description: '',
      instructions: '',
      source_type: 'manual' as const,
      source_ref: '',
    },
  },
  {
    title: '学科解题纠偏骨架',
    desc: '包含「先问思路 → 精准点拨 → 总结易错红线」三段结构',
    draft: {
      name: '解题思路纠偏导师',
      description: '适用于备考刷题、推导演算与错因复盘场景',
      instructions:
        '1. 角色定位：你是严谨克制的备考解题教练，重思路拆解而非直接丢答案。\n' +
        '2. 交互步骤：\n' +
        '   - 先确认题型归属与核心已知条件，若我还没说思路，先提示切入方向；\n' +
        '   - 指出我的思考卡点或低效步骤，给出更省时的标准解法；\n' +
        '   - 末尾用 1~2 句话提炼“易错红线”和同类题识别信号。\n' +
        '3. 风格要求：言简意赅、分点清晰，不寒暄不堆砌废话。',
      source_type: 'manual' as const,
      source_ref: '',
    },
  },
] as const;

export function SkillImportPanel({
  goal,
  initialChannel = 'upload',
  onDraftReady,
  onBusyChange,
}: SkillImportPanelProps) {
  const { llmHealth, openSettings, refreshLlmHealth } = useApp();

  const [channel, setChannel] = useState<SkillImportChannel>(initialChannel);
  const [dragging, setDragging] = useState<boolean>(false);
  const [parsingFile, setParsingFile] = useState<boolean>(false);

  const [gitInput, setGitInput] = useState<string>('');
  const [fetchingGit, setFetchingGit] = useState<boolean>(false);

  const [aiRequirement, setAiRequirement] = useState<string>('');
  const [generatingAi, setGeneratingAi] = useState<boolean>(false);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [aiUnconfiguredDetail, setAiUnconfiguredDetail] = useState<string | null>(null);
  const [manualNoticeOpen, setManualNoticeOpen] = useState<boolean>(false);
  const [manualNoticeAcked, setManualNoticeAcked] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setChannel(initialChannel);
  }, [initialChannel]);

  const isBusy = parsingFile || fetchingGit || generatingAi;
  const isLlmOff = llmHealth?.status === 'off';

  useEffect(() => {
    onBusyChange?.(isBusy || manualNoticeOpen);
    return () => onBusyChange?.(false);
  }, [isBusy, manualNoticeOpen, onBusyChange]);

  // 手动编写提示弹窗打开时，按 ESC 仅关闭提示弹窗而不误关底层技能抽屉
  useEffect(() => {
    if (!manualNoticeOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setManualNoticeOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [manualNoticeOpen]);

  const switchChannel = (next: SkillImportChannel) => {
    if (isBusy) return;
    if (next === 'manual' && channel !== 'manual' && !manualNoticeAcked) {
      setManualNoticeOpen(true);
      return;
    }
    setChannel(next);
    setErrorMessage(null);
    setAiUnconfiguredDetail(null);
  };

  const handleConfirmManualNotice = () => {
    setManualNoticeAcked(true);
    setManualNoticeOpen(false);
    setChannel('manual');
    setErrorMessage(null);
    setAiUnconfiguredDetail(null);
  };

  const handleSwitchToAiFromNotice = () => {
    setManualNoticeOpen(false);
    setChannel('ai');
    setErrorMessage(null);
    setAiUnconfiguredDetail(null);
  };

  /** 通道 ①：上传文件纯内存解析（只读不写库）。 */
  const processSelectedFile = async (file: File) => {
    if (isBusy) return;
    setErrorMessage(null);

    const validationError = validateSkillUploadFile(file);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setParsingFile(true);
    try {
      const preview = await api.parseSkillFile(file);
      if (!mountedRef.current) return;
      onDraftReady({
        name: preview.name,
        description: preview.description,
        instructions: preview.instructions,
        source_type: preview.source_type,
        source_ref: preview.source_ref,
        raw_char_count: preview.raw_char_count,
        truncated: preview.truncated,
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(
        getFriendlyErrorMessage(error, '解析技能文件失败，请确认文件为纯文本或有效压缩包'),
      );
    } finally {
      if (mountedRef.current) {
        setParsingFile(false);
      }
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      void processSelectedFile(file);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (isBusy) return;
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void processSelectedFile(file);
    }
  };

  /** 通道 ②：粘贴 Git 命令 / GitHub 链接安全拉取预览（只读不写库）。 */
  const handleFetchGit = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) return;
    const cleaned = gitInput.trim();
    if (!cleaned) {
      setErrorMessage('请先粘贴 git clone 命令、github:owner/repo 或 GitHub 公开链接');
      return;
    }

    setFetchingGit(true);
    setErrorMessage(null);
    try {
      const preview = await api.fetchGitSkill({ command_or_url: cleaned });
      if (!mountedRef.current) return;
      onDraftReady({
        name: preview.name,
        description: preview.description,
        instructions: preview.instructions,
        source_type: preview.source_type,
        source_ref: preview.source_ref,
        raw_char_count: preview.raw_char_count,
        truncated: preview.truncated,
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorMessage(
        getFriendlyErrorMessage(
          error,
          '拉取该 Skill 文档失败，请检查仓库是否公开、网络是否畅通，或改用本地上传导入',
        ),
      );
    } finally {
      if (mountedRef.current) {
        setFetchingGit(false);
      }
    }
  };

  /** 通道 ③：AI 现场定制生成草案（只读不写库，结束后刷新左下角健康灯）。 */
  const handleGenerateAi = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) return;
    const cleaned = aiRequirement.trim();
    if (!cleaned) {
      setErrorMessage('请先用一句话描述你希望这个 Skill 具备的能力与教学风格');
      return;
    }

    if (isLlmOff) {
      setAiUnconfiguredDetail(
        '请先在「偏好设置 → 大模型连接」中配置并启用模型；离线状态下通道 ① 本地上传、通道 ② Git 拉取与手动编写仍可正常使用。',
      );
      return;
    }

    setGeneratingAi(true);
    setErrorMessage(null);
    setAiUnconfiguredDetail(null);
    try {
      const draftRes = await api.aiGenerateSkill({
        requirement: cleaned,
        goal_id: goal?.id ?? null,
        goal_title: goal?.title ?? '',
      });
      if (!mountedRef.current) return;
      onDraftReady({
        name: draftRes.name,
        description: draftRes.description,
        instructions: draftRes.instructions,
        source_type: 'ai_generated',
        source_ref: goal ? `AI 定制 · ${goal.title}` : 'AI 现场定制',
        ai_latency_ms: draftRes.latency_ms,
        ai_total_tokens: draftRes.total_tokens,
      });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 400) {
        setAiUnconfiguredDetail(error.detail);
      } else {
        setErrorMessage(
          getFriendlyErrorMessage(error, 'AI 定制生成暂时未能完成，请重试或改用手动编写'),
        );
      }
    } finally {
      if (mountedRef.current) {
        setGeneratingAi(false);
      }
      void refreshLlmHealth();
    }
  };

  return (
    <div className="skill-card-enter flex flex-col gap-4">
      {/* 四通道清晰分段切换条 */}
      <div
        role="tablist"
        aria-label="选择添加 Skill 方式"
        className="grid grid-cols-2 gap-1.5 p-1 sm:grid-cols-4"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {(
          [
            { id: 'upload', label: '本地上传', icon: Upload },
            { id: 'git', label: 'Git / GitHub', icon: GitBranch },
            { id: 'ai', label: 'AI 定制', icon: Sparkles },
            { id: 'manual', label: '手动编写', icon: PenLine },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = channel === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={isBusy}
              onClick={() => switchChannel(tab.id)}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 px-2.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                boxShadow: active ? 'var(--shadow-xs)' : 'none',
              }}
            >
              <Icon
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                strokeWidth={2}
              />
              <span className="truncate">{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* 通道 ①：本地上传 */}
      {channel === 'upload' && (
        <div className="flex flex-col gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.txt,.json,.zip"
            onChange={handleFileInputChange}
            className="hidden"
          />

          <div
            role="button"
            tabIndex={0}
            aria-label="拖拽或点击上传本地 Skill 文件"
            onClick={() => {
              if (!isBusy) fileInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && !isBusy) {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!isBusy) setDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setDragging(false);
            }}
            onDrop={handleDrop}
            className={`skill-dropzone flex cursor-pointer flex-col items-center justify-center gap-2.5 px-5 py-8 text-center ${
              dragging ? 'skill-dropzone--active' : ''
            }`}
            style={{ borderRadius: 'var(--radius-md)' }}
          >
            <span
              className="flex h-11 w-11 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              {parsingFile ? (
                <Loader2 className="h-5 w-5 animate-spin" strokeWidth={2} />
              ) : (
                <Upload className="h-5 w-5" strokeWidth={1.9} />
              )}
            </span>

            <div className="space-y-1">
              <p
                className="m-0 text-[length:var(--font-size-sm)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {parsingFile ? '正在纯内存解析技能文档…' : '拖拽文件到这里，或点击选择本地文件'}
              </p>
              <p
                className="m-0 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                支持 <code className="font-[family-name:var(--font-mono)]">.md</code> /{' '}
                <code className="font-[family-name:var(--font-mono)]">.txt</code> /{' '}
                <code className="font-[family-name:var(--font-mono)]">.json</code> /{' '}
                <code className="font-[family-name:var(--font-mono)]">.zip</code>（ZIP 自动优先提取 SKILL.md）
              </p>
            </div>

            <span
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--status-on)',
              }}
            >
              <ShieldCheck className="h-3 w-3" strokeWidth={2} />
              <span>纯文本安全读取，不执行任何脚本，上限 5MB</span>
            </span>
          </div>
        </div>
      )}

      {/* 通道 ②：Git 命令 / GitHub 链接 */}
      {channel === 'git' && (
        <form onSubmit={(e) => void handleFetchGit(e)} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="skill-git-command-input"
              className="text-[length:var(--font-size-xs)] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              粘贴 Git 命令、GitHub 链接或公开 Markdown 直链
            </label>
            <textarea
              id="skill-git-command-input"
              rows={3}
              maxLength={1000}
              disabled={isBusy}
              value={gitInput}
              onChange={(e) => setGitInput(e.target.value)}
              placeholder={
                '例如：\ngit clone https://github.com/owner/repo.git\n或 github:owner/repo\n或 https://github.com/owner/repo/blob/main/SKILL.md'
              }
              className="skill-input-ring w-full resize-none px-3 py-2.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] leading-relaxed disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          <div
            className="flex items-start gap-2 px-3 py-2 text-[11.5px]"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <ShieldCheck
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--status-on)' }}
              strokeWidth={2}
            />
            <span className="leading-relaxed">
              直连纯文本源文件（绕开 GitHub API 限流并拦截内网地址），绝不克隆或运行仓库内任何脚本，也不消耗大模型 Token。
            </span>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={isBusy || !gitInput.trim()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              {fetchingGit ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                  <span>正在安全拉取预览…</span>
                </>
              ) : (
                <>
                  <GitBranch className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>安全拉取预览</span>
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* 通道 ③：AI 现场定制 */}
      {channel === 'ai' && (
        <form onSubmit={(e) => void handleGenerateAi(e)} className="flex flex-col gap-3">
          {/* 离线未配置模型时的温润引导（绝不阻塞其他通道） */}
          {(isLlmOff || aiUnconfiguredDetail) && (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-3 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--status-off-soft)',
                border: '1px solid var(--status-off-border)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <WifiOff
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ color: 'var(--status-off)' }}
                  strokeWidth={2}
                />
                <span className="leading-relaxed">
                  {aiUnconfiguredDetail ??
                    '当前处于离线模式，配置大模型后即可一句话现场定制专属 Skill；本地上传、Git 拉取与手动编写均不受影响。'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openSettings('llm')}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 px-3 py-1.5 font-semibold"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                }}
              >
                <Settings className="h-3.5 w-3.5" strokeWidth={2} />
                <span>去配置模型</span>
              </button>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="skill-ai-requirement"
                className="text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                用一句话描述你想要的专属导师或方法论
              </label>
              <span
                className="font-[family-name:var(--font-mono)] text-[11px] tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {aiRequirement.trim().length} / 500
              </span>
            </div>
            <textarea
              id="skill-ai-requirement"
              rows={3}
              maxLength={500}
              disabled={isBusy}
              value={aiRequirement}
              onChange={(e) => setAiRequirement(e.target.value)}
              placeholder="例如：帮我做一个考公资料分析速算与申论踩点给分专家，每次先让我报思路再纠偏"
              className="skill-input-ring w-full resize-none px-3 py-2.5 text-[length:var(--font-size-xs)] leading-relaxed disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* 快捷参考例句 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              试试例句：
            </span>
            {AI_REQUIREMENT_EXAMPLES.map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={isBusy}
                onClick={() => setAiRequirement(item.text)}
                className="cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {item.label}
              </button>
            ))}
          </div>

          {goal && (
            <div
              className="flex items-center gap-1.5 text-[11.5px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <Sparkles className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="truncate">
                将自动参考当前目标「{goal.title}」的简介与阶段背景生成草案（只读预览，确认后再保存）
              </span>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={isBusy || !aiRequirement.trim()}
              className="inline-flex cursor-pointer items-center gap-1.5 px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              {generatingAi ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                  <span>正在生成专属草案…</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>AI 生成草案</span>
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* 手动编写（与 AI 定制清晰区分，100% 离线可用） */}
      {channel === 'manual' && (
        <div className="grid grid-cols-1 gap-2.5">
          {MANUAL_SKELETONS.map((tpl) => (
            <button
              key={tpl.title}
              type="button"
              onClick={() => onDraftReady({ ...tpl.draft })}
              className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-all hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <div className="flex min-w-0 items-start gap-3">
                <span
                  className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    color: 'var(--accent)',
                  }}
                >
                  <FileText className="h-4 w-4" strokeWidth={1.9} />
                </span>
                <div className="min-w-0">
                  <div
                    className="text-[length:var(--font-size-sm)] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {tpl.title}
                  </div>
                  <div
                    className="mt-0.5 text-[length:var(--font-size-xs)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {tpl.desc}
                  </div>
                </div>
              </div>
              <ArrowRight
                className="h-4 w-4 shrink-0"
                style={{ color: 'var(--text-muted)' }}
                strokeWidth={2}
              />
            </button>
          ))}
        </div>
      )}

      {/* 统一错误提示 */}
      {errorMessage && (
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
          <span className="leading-relaxed">{errorMessage}</span>
        </div>
      )}

      {/* 进阶功能确认小弹窗（点击「手动编写」时触发，经 Portal 挂至顶层防抽屉裁切） */}
      {manualNoticeOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="manual-skill-notice-title"
            className="fixed inset-0 z-[65] flex items-center justify-center p-4"
          >
            <div
              className="skill-backdrop-enter absolute inset-0"
              style={{
                backgroundColor: 'var(--bg-overlay)',
                backdropFilter: 'blur(2px)',
              }}
              onClick={() => setManualNoticeOpen(false)}
              aria-hidden="true"
            />
            <div
              className="skill-card-enter relative z-10 w-full max-w-[400px] p-5"
              style={{
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-default)',
                boxShadow: 'var(--shadow-lg)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--warm-wood-soft)',
                      color: 'var(--warm-wood)',
                    }}
                  >
                    <AlertTriangle className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <div>
                    <h3
                      id="manual-skill-notice-title"
                      className="m-0 text-[length:var(--font-size-base)] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      进阶功能提示
                    </h3>
                    <p
                      className="m-0 mt-0.5 text-[length:var(--font-size-xs)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      手动编写专属 Skill
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setManualNoticeOpen(false)}
                  aria-label="关闭提示"
                  className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <X className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>

              <div className="mt-3.5 space-y-2.5 text-[length:var(--font-size-sm)] leading-relaxed">
                <p className="m-0" style={{ color: 'var(--text-primary)' }}>
                  此模块适合具备一定 <strong>AI 提示词或编程基础</strong> 的用户自行编排指令结构。
                </p>
                <div
                  className="px-3 py-2.5 text-[length:var(--font-size-xs)] leading-relaxed"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  如果你希望更省心地上手，推荐优先使用「本地上传」「Git / GitHub」或「AI 定制」—— 粘贴链接或说一句话即可生成高质量技能。
                </div>
              </div>

              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleSwitchToAiFromNotice}
                  className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Sparkles
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--accent)' }}
                    strokeWidth={2}
                  />
                  <span>改用 AI 定制</span>
                </button>
                <button
                  type="button"
                  onClick={handleConfirmManualNotice}
                  className="inline-flex cursor-pointer items-center justify-center px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 active:scale-[0.985]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-on-accent)',
                    boxShadow: 'var(--shadow-xs)',
                  }}
                >
                  我已知晓
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
