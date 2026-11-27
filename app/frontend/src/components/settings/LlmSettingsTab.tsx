/**
 * 设置中心「大模型连接」页签（LlmSettingsTab）。
 *
 * 职责：
 * 1. 顶部紧凑展示当前 API 四态连接状态条（直接联动 `useApp().llmHealth`），
 *    未配置时温和强调“离线本体 100% 独立可用”；
 * 2. 多厂商模型配置管理列表：展示已保存配置卡，支持一键设为激活/停用、单卡测速、编辑与轻确认删除；
 * 3. 新建/编辑配置表单：内置 7 大主流服务商一键预设填充（DeepSeek、阿里云百炼、Google Gemini、
 *    OpenAI、本地 Ollama、本地 LM Studio、自定义兼容站），密钥默认掩码 + 显隐切换 + 编辑态留空保活；
 * 4. 支持在表单编辑态直接发起临时覆盖参数连通性测试，所有保存/切换/删除/测速完成后立即调用
 *    `refreshLlmHealth()` 实时同步侧边栏左下角健康灯。
 */

import { useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  Brain,
  Check,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  PowerOff,
  Server,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import type {
  LlmProfileIn,
  LlmProfileOut,
  LlmStatus,
  LlmTestIn,
  LlmTestOut,
  ReasoningEffortLevel,
} from '@/types/api';

interface ProviderPreset {
  id: string;
  label: string;
  provider: string;
  baseUrl: string;
  model: string;
  keyless: boolean;
  modelPlaceholder: string;
}

/** 主流大模型服务商一键预设目录（严格对齐 OpenAI 兼容协议标准地址）。 */
const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    keyless: false,
    modelPlaceholder: '例如 deepseek-flash / deepseek-chat / deepseek-reasoner',
  },
  {
    id: 'dashscope',
    label: '阿里云百炼',
    provider: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    keyless: false,
    modelPlaceholder: '例如 qwen-plus / qwen-max',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    model: 'gemini-2.5-flash',
    keyless: false,
    modelPlaceholder: '例如 gemini-2.5-flash / gemini-2.5-pro',
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    keyless: false,
    modelPlaceholder: '例如 gpt-4o-mini / gpt-4.1',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    keyless: true,
    modelPlaceholder: '例如 qwen2.5:7b / llama3.1:8b',
  },
  {
    id: 'lmstudio',
    label: '本地 LM Studio',
    provider: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: '',
    keyless: true,
    modelPlaceholder: '填入 LM Studio 中已加载的模型名称',
  },
  {
    id: 'custom',
    label: '自定义兼容站',
    provider: 'custom',
    baseUrl: '',
    model: '',
    keyless: false,
    modelPlaceholder: '输入目标模型名称',
  },
];

const KEYLESS_TOKENS = ['ollama', 'lmstudio', 'lm-studio', 'local'] as const;

const PRESET_DEFAULT_NAMES = new Set(PROVIDER_PRESETS.map((p) => p.label));

/** 五档默认思考强度配置项（与后端 `ReasoningEffortLevel` 1:1 对齐）。 */
const THINKING_EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffortLevel;
  label: string;
  badgeLabel: string;
  hint: string;
}> = [
  {
    value: 'auto',
    label: '智能省流',
    badgeLabel: '智能',
    hint: '按任务与 Skill 自动控费升降档',
  },
  {
    value: 'none',
    label: '关闭',
    badgeLabel: '关闭',
    hint: '显式关闭思考链，响应最快最省 Token',
  },
  {
    value: 'low',
    label: '轻度',
    badgeLabel: '轻度',
    hint: '轻度推理，速度与条理均衡',
  },
  {
    value: 'high',
    label: '深度',
    badgeLabel: '深度',
    hint: '深度推理，适合复杂推演与 Skill 复盘',
  },
  {
    value: 'max',
    label: '极致',
    badgeLabel: '极致',
    hint: '最高推理深度，适合数理与压轴硬核拆解',
  },
];

function getThinkingEffortBadgeLabel(effort?: ReasoningEffortLevel): string {
  const matched = THINKING_EFFORT_OPTIONS.find((item) => item.value === effort);
  return matched ? matched.badgeLabel : '智能';
}

function isKeylessProvider(provider: string): boolean {
  const lower = provider.trim().toLowerCase();
  return KEYLESS_TOKENS.some((token) => lower.includes(token));
}

function getProviderBadgeLabel(provider: string): string {
  const lower = provider.trim().toLowerCase();
  const matched = PROVIDER_PRESETS.find((item) => item.provider === lower);
  if (matched) return matched.label;
  if (!lower) return '通用兼容';
  return provider;
}

interface StatusBannerStyle {
  title: string;
  subtitle: string;
  dotColor: string;
  softBg: string;
  borderColor: string;
}

function resolveHealthBanner(status: LlmStatus, backendOnline: boolean): StatusBannerStyle {
  if (!backendOnline) {
    return {
      title: '本地服务暂未连接',
      subtitle: '请确认本地学习后端已启动，离线核心学习功能不受大模型影响。',
      dotColor: 'var(--status-off)',
      softBg: 'var(--status-off-soft)',
      borderColor: 'var(--status-off-border)',
    };
  }
  switch (status) {
    case 'on':
      return {
        title: '大模型连接正常',
        subtitle: '已就绪，可用于后续规划拆解、费曼验收与上下文答疑等 AI 增压功能。',
        dotColor: 'var(--status-on)',
        softBg: 'var(--status-on-soft)',
        borderColor: 'var(--status-on-border)',
      };
    case 'idle':
      return {
        title: '已配置模型，等待连通测试',
        subtitle: '配置已安全保存，点击下方「测速」即可立即点亮状态灯。',
        dotColor: 'var(--status-idle)',
        softBg: 'var(--status-idle-soft)',
        borderColor: 'var(--status-idle-border)',
      };
    case 'bad':
      return {
        title: '最近一次大模型调用异常',
        subtitle: '请检查 API Key、接口地址或本地模型服务是否正在运行；离线本体功能完全正常。',
        dotColor: 'var(--status-bad)',
        softBg: 'var(--status-bad-soft)',
        borderColor: 'var(--status-bad-border)',
      };
    case 'off':
    default:
      return {
        title: '纯离线模式（未启用大模型）',
        subtitle: '离线本体 100% 独立可用，大模型仅用于后续 AI 增压功能，可随时按需配置。',
        dotColor: 'var(--status-off)',
        softBg: 'var(--status-off-soft)',
        borderColor: 'var(--status-off-border)',
      };
  }
}

interface ProfileFormState {
  mode: 'create' | 'edit';
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  thinkingEffort: ReasoningEffortLevel;
  hasExistingKey: boolean;
  existingKeyMasked: string;
  activateOnSave: boolean;
}

/** 将已保存的只读模型配置转为写入态（省略 api_key 以触发后端原密钥保活，完整保留思考强度）。 */
function toPreservedProfileIn(profile: LlmProfileOut): LlmProfileIn {
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    base_url: profile.base_url,
    model: profile.model,
    thinking_effort: profile.thinking_effort ?? 'auto',
  };
}

/** 生成简洁且唯一的本地配置 ID。 */
function generateProfileId(provider: string, existingIds: Set<string>): string {
  const safePrefix =
    provider
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '') || 'custom';
  let candidate = `${safePrefix}-${Date.now().toString(36).slice(-5)}`;
  let index = 1;
  while (existingIds.has(candidate)) {
    candidate = `${safePrefix}-${Date.now().toString(36).slice(-5)}-${index}`;
    index += 1;
  }
  return candidate;
}

export function LlmSettingsTab() {
  const { settings, settingsSaving, updateSettings } = useTheme();
  const { backendOnline, llmHealth, refreshLlmHealth, showToast } = useApp();

  const profiles = settings?.llm.profiles ?? [];
  const activeProfileId = settings?.llm.active_profile_id ?? '';

  const [form, setForm] = useState<ProfileFormState | null>(null);
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formTesting, setFormTesting] = useState<boolean>(false);
  const [formTestResult, setFormTestResult] = useState<LlmTestOut | null>(null);

  const [testingProfileId, setTestingProfileId] = useState<string | null>(null);
  const [cardTestResults, setCardTestResults] = useState<Record<string, LlmTestOut>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [savingAction, setSavingAction] = useState<boolean>(false);

  const effectiveStatus: LlmStatus = !backendOnline
    ? 'off'
    : (llmHealth?.status ?? 'off');
  const healthBanner = resolveHealthBanner(effectiveStatus, backendOnline);

  const openCreateForm = (preset?: ProviderPreset) => {
    const chosen = preset ?? PROVIDER_PRESETS[0];
    setForm({
      mode: 'create',
      id: '',
      name: chosen.label,
      provider: chosen.provider,
      baseUrl: chosen.baseUrl,
      model: chosen.model,
      apiKey: '',
      thinkingEffort: 'auto',
      hasExistingKey: false,
      existingKeyMasked: '',
      activateOnSave: true,
    });
    setShowApiKey(false);
    setFormError(null);
    setFormTestResult(null);
    setConfirmDeleteId(null);
  };

  const openEditForm = (profile: LlmProfileOut) => {
    setForm({
      mode: 'edit',
      id: profile.id,
      name: profile.name,
      provider: profile.provider || 'custom',
      baseUrl: profile.base_url,
      model: profile.model,
      apiKey: '',
      thinkingEffort: profile.thinking_effort ?? 'auto',
      hasExistingKey: profile.has_api_key,
      existingKeyMasked: profile.api_key_masked,
      activateOnSave: profile.id === activeProfileId,
    });
    setShowApiKey(false);
    setFormError(null);
    setFormTestResult(null);
    setConfirmDeleteId(null);
  };

  const handleApplyPreset = (preset: ProviderPreset) => {
    setForm((prev) => {
      if (!prev) return prev;
      const shouldReplaceName =
        prev.mode === 'create' &&
        (!prev.name.trim() || PRESET_DEFAULT_NAMES.has(prev.name.trim()));
      return {
        ...prev,
        provider: preset.provider,
        baseUrl: preset.baseUrl,
        model: preset.model,
        name: shouldReplaceName ? preset.label : prev.name,
      };
    });
    setFormError(null);
    setFormTestResult(null);
  };

  const handleActivateProfile = async (nextActiveId: string) => {
    if (savingAction || settingsSaving) return;
    setSavingAction(true);
    try {
      await updateSettings({
        llm: {
          active_profile_id: nextActiveId,
        },
      });
      await refreshLlmHealth();
      if (nextActiveId) {
        const target = profiles.find((p) => p.id === nextActiveId);
        showToast(`已切换当前激活模型为「${target?.name || nextActiveId}」`, 'success');
      } else {
        showToast('已停用大模型，当前保持纯净离线模式', 'info');
      }
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '切换激活配置失败，请稍后重试'), 'error');
    } finally {
      setSavingAction(false);
    }
  };

  const handleDeleteProfile = async (targetId: string) => {
    if (savingAction || settingsSaving) return;
    setSavingAction(true);
    try {
      const remaining: LlmProfileIn[] = profiles
        .filter((item) => item.id !== targetId)
        .map(toPreservedProfileIn);
      const nextActiveId = activeProfileId === targetId ? '' : activeProfileId;

      await updateSettings({
        llm: {
          active_profile_id: nextActiveId,
          profiles: remaining,
        },
      });
      await refreshLlmHealth();
      setConfirmDeleteId(null);
      if (form?.mode === 'edit' && form.id === targetId) {
        setForm(null);
      }
      showToast('已删除该大模型配置', 'success');
    } catch (error) {
      showToast(getFriendlyErrorMessage(error, '删除配置失败，请稍后重试'), 'error');
    } finally {
      setSavingAction(false);
    }
  };

  const handleTestCard = async (profile: LlmProfileOut) => {
    if (testingProfileId !== null || formTesting) return;
    setTestingProfileId(profile.id);
    try {
      const result = await api.testLlm({ profile_id: profile.id });
      setCardTestResults((prev) => ({ ...prev, [profile.id]: result }));
      await refreshLlmHealth();
      if (result.ok) {
        showToast(`连接成功 · ${result.latency_ms}ms`, 'success');
      } else {
        showToast(result.message || '模型连通性测试未通过', 'warning');
      }
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '测速请求未能发出，请确认本地后端已启动');
      setCardTestResults((prev) => ({
        ...prev,
        [profile.id]: {
          ok: false,
          latency_ms: 0,
          model: profile.model,
          message: msg,
          error_code: 'network',
        },
      }));
      showToast(msg, 'error');
    } finally {
      setTestingProfileId(null);
    }
  };

  const handleTestForm = async () => {
    if (!form || formTesting || testingProfileId !== null) return;

    const baseUrl = form.baseUrl.trim();
    const model = form.model.trim();
    const apiKey = form.apiKey.trim();
    const keyless = isKeylessProvider(form.provider);

    if (!baseUrl) {
      setFormError('请先填写接口地址（Base URL）再测试连接。');
      return;
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      setFormError('接口地址必须以 http:// 或 https:// 开头。');
      return;
    }
    if (!model) {
      setFormError('请先填写模型名称（Model）再测试连接。');
      return;
    }
    if (!keyless && !apiKey && !(form.mode === 'edit' && form.hasExistingKey)) {
      setFormError('该云端渠道需要填写 API Key 后才能测试连接。');
      return;
    }

    setFormError(null);
    setFormTesting(true);
    setFormTestResult(null);

    const payload: LlmTestIn = {
      profile_id: form.mode === 'edit' ? form.id : null,
      base_url: baseUrl,
      model,
      provider: form.provider.trim() || 'custom',
      api_key: apiKey || null,
    };

    try {
      const result = await api.testLlm(payload);
      setFormTestResult(result);
      await refreshLlmHealth();
      if (result.ok) {
        showToast(`连接成功 · ${result.latency_ms}ms`, 'success');
      } else {
        showToast(result.message || '连通性测试未通过', 'warning');
      }
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '测试连接失败，请确认本地后端已启动');
      setFormTestResult({
        ok: false,
        latency_ms: 0,
        model,
        message: msg,
        error_code: 'network',
      });
      showToast(msg, 'error');
    } finally {
      setFormTesting(false);
    }
  };

  const handleSaveForm = async (event: FormEvent) => {
    event.preventDefault();
    if (!form || savingAction || settingsSaving) return;

    const name = form.name.trim();
    const baseUrl = form.baseUrl.trim();
    const model = form.model.trim();
    const provider = form.provider.trim() || 'custom';
    const apiKey = form.apiKey.trim();

    if (!name) {
      setFormError('请填写配置名称，方便在多套模型间区分。');
      return;
    }
    if (!baseUrl) {
      setFormError('请填写接口地址（Base URL）。');
      return;
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      setFormError('接口地址格式不正确，必须以 http:// 或 https:// 开头。');
      return;
    }
    if (!model) {
      setFormError('请填写模型名称（例如 deepseek-chat、qwen-plus 或本地模型名）。');
      return;
    }

    setFormError(null);
    setSavingAction(true);

    try {
      const existingIds = new Set(profiles.map((item) => item.id));
      const targetId =
        form.mode === 'edit' ? form.id : generateProfileId(provider, existingIds);

      const newEntry: LlmProfileIn = {
        id: targetId,
        name,
        provider,
        base_url: baseUrl,
        model,
        thinking_effort: form.thinkingEffort,
        // 仅当用户输入了非空新密钥才传，留空时由后端保留已存密钥
        ...(apiKey ? { api_key: apiKey } : {}),
      };

      let nextProfiles: LlmProfileIn[];
      if (form.mode === 'edit') {
        nextProfiles = profiles.map((item) =>
          item.id === targetId ? newEntry : toPreservedProfileIn(item),
        );
      } else {
        nextProfiles = [...profiles.map(toPreservedProfileIn), newEntry];
      }

      let nextActiveId = activeProfileId;
      if (form.activateOnSave) {
        nextActiveId = targetId;
      } else if (form.mode === 'edit' && activeProfileId === targetId) {
        nextActiveId = '';
      }

      await updateSettings({
        llm: {
          active_profile_id: nextActiveId,
          profiles: nextProfiles,
        },
      });
      await refreshLlmHealth();
      setForm(null);
      setFormTestResult(null);
      showToast(
        form.mode === 'edit'
          ? `已更新配置「${name}」`
          : `已保存新配置「${name}」`,
        'success',
      );
    } catch (error) {
      const msg = getFriendlyErrorMessage(error, '模型配置保存失败，请检查表单内容后重试');
      setFormError(msg);
      showToast(msg, 'error');
    } finally {
      setSavingAction(false);
    }
  };

  const activeProfile = profiles.find((item) => item.id === activeProfileId) ?? null;
  const activePresetMeta = form
    ? PROVIDER_PRESETS.find((item) => item.provider === form.provider)
    : undefined;
  const formIsKeyless = form ? isKeylessProvider(form.provider) : false;
  const busy = savingAction || settingsSaving;

  return (
    <div className="space-y-6">
      {/* 区块 1：顶部紧凑四态连接状态条 */}
      <section
        aria-label="当前大模型连接状态"
        className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
        style={{
          backgroundColor: healthBanner.softBg,
          border: `1px solid ${healthBanner.borderColor}`,
          borderRadius: 'var(--radius-lg)',
        }}
      >
        <div className="flex min-w-0 items-start gap-3">
          <span className="relative mt-1.5 flex h-2.5 w-2.5 shrink-0 items-center justify-center">
            {(effectiveStatus === 'on' || effectiveStatus === 'bad') && (
              <span
                className="animate-breathe absolute inset-0 rounded-full"
                style={{
                  backgroundColor: healthBanner.dotColor,
                  opacity: 0.32,
                  transform: 'scale(1.8)',
                }}
              />
            )}
            <span
              className="relative h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: healthBanner.dotColor }}
            />
          </span>

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                {healthBanner.title}
              </span>

              {llmHealth?.configured && (llmHealth.active_profile_name || llmHealth.active_model) && (
                <span
                  className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {llmHealth.active_profile_name || llmHealth.active_model}
                  {llmHealth.active_profile_name && llmHealth.active_model
                    ? ` · ${llmHealth.active_model}`
                    : ''}
                </span>
              )}

              {effectiveStatus === 'on' && typeof llmHealth?.last_latency_ms === 'number' && (
                <span
                  className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-semibold"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--status-on)',
                  }}
                >
                  {llmHealth.last_latency_ms}ms
                </span>
              )}
            </div>

            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              {healthBanner.subtitle}
            </p>
          </div>
        </div>

        {activeProfile && backendOnline && (
          <button
            type="button"
            disabled={testingProfileId !== null || formTesting}
            onClick={() => void handleTestCard(activeProfile)}
            className="flex shrink-0 cursor-pointer items-center justify-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-wait disabled:opacity-55"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-primary)',
            }}
          >
            {testingProfileId === activeProfile.id ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
            ) : (
              <Activity className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
            )}
            <span>{testingProfileId === activeProfile.id ? '测速中…' : '测速当前配置'}</span>
          </button>
        )}
      </section>

      {/* 区块 2：新建 / 编辑配置表单（点击新建或编辑时展开在醒目位置） */}
      {form && (
        <form
          onSubmit={(e) => void handleSaveForm(e)}
          className="space-y-4 p-4 sm:p-5"
          style={{
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1.5px solid var(--accent-border)',
            borderRadius: 'var(--radius-lg)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cpu className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <h3 className="m-0 text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                {form.mode === 'create' ? '新建大模型配置' : `编辑配置 · ${form.name || form.id}`}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => {
                setForm(null);
                setFormError(null);
                setFormTestResult(null);
              }}
              className="cursor-pointer text-[length:var(--font-size-xs)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
            >
              收起表单
            </button>
          </div>

          {/* 7 大主流服务商快捷预设 */}
          <div>
            <div className="mb-2 text-[length:var(--font-size-xs)] font-medium text-[var(--text-secondary)]">
              主流服务商一键填充（OpenAI 兼容接口）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PROVIDER_PRESETS.map((preset) => {
                const selected = form.provider === preset.provider;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleApplyPreset(preset)}
                    className="cursor-pointer px-2.5 py-1 text-[11.5px] font-medium transition-all duration-150"
                    style={{
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: selected ? 'var(--accent)' : 'var(--bg-surface)',
                      color: selected ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                      border: `1px solid ${selected ? 'var(--accent)' : 'var(--border-default)'}`,
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 表单核心字段 */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]">
                配置名称
              </span>
              <input
                type="text"
                value={form.name}
                onChange={(e) => {
                  setForm((prev) => (prev ? { ...prev, name: e.target.value } : prev));
                  if (formError) setFormError(null);
                }}
                placeholder="例如 DeepSeek 官方"
                maxLength={48}
                className="h-9 px-3 text-[length:var(--font-size-xs)] outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)',
                }}
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]">
                模型名称（Model）
              </span>
              <input
                type="text"
                value={form.model}
                onChange={(e) => {
                  setForm((prev) => (prev ? { ...prev, model: e.target.value } : prev));
                  if (formError) setFormError(null);
                }}
                placeholder={activePresetMeta?.modelPlaceholder ?? '输入模型名称'}
                className="h-9 px-3 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)',
                }}
              />
            </label>

            <label className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]">
                接口地址（Base URL）
              </span>
              <input
                type="url"
                value={form.baseUrl}
                onChange={(e) => {
                  setForm((prev) => (prev ? { ...prev, baseUrl: e.target.value } : prev));
                  if (formError) setFormError(null);
                }}
                placeholder="https://api.deepseek.com/v1"
                className="h-9 px-3 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)',
                }}
              />
            </label>

            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="llm-api-key-input"
                  className="text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]"
                >
                  API Key
                </label>
                {formIsKeyless ? (
                  <span
                    className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--status-on-soft)',
                      color: 'var(--status-on)',
                    }}
                  >
                    本地运行无需 API Key
                  </span>
                ) : form.mode === 'edit' && form.hasExistingKey ? (
                  <span
                    className="flex items-center gap-1 text-[11px] font-medium"
                    style={{ color: 'var(--status-on)' }}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>
                      已安全保存（
                      <code className="font-[family-name:var(--font-mono)]">
                        {form.existingKeyMasked}
                      </code>
                      ），留空则保留原密钥
                    </span>
                  </span>
                ) : null}
              </div>

              <div className="relative flex items-center">
                <input
                  id="llm-api-key-input"
                  type={showApiKey ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={form.apiKey}
                  onChange={(e) => {
                    setForm((prev) => (prev ? { ...prev, apiKey: e.target.value } : prev));
                    if (formError) setFormError(null);
                  }}
                  placeholder={
                    formIsKeyless
                      ? '本地运行无需填写（如开启了本地鉴权可按需输入）'
                      : form.mode === 'edit' && form.hasExistingKey
                        ? '留空保留原密钥，输入新密钥将覆盖'
                        : '请输入服务商提供的 API Key'
                  }
                  className="h-9 w-full pr-10 pl-3 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-primary)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey((prev) => !prev)}
                  aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                  className="absolute right-2 flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {showApiKey ? (
                    <EyeOff className="h-3.5 w-3.5" strokeWidth={2} />
                  ) : (
                    <Eye className="h-3.5 w-3.5" strokeWidth={2} />
                  )}
                </button>
              </div>
            </div>

            {/* 默认思考强度五档分段选择器 */}
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-medium text-[var(--text-primary)]">
                  <Brain className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                  <span>默认思考强度</span>
                </span>
                <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
                  {form.thinkingEffort}
                </span>
              </div>
              <div
                role="radiogroup"
                aria-label="默认思考强度"
                className="grid grid-cols-2 gap-1 p-1 sm:grid-cols-5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                {THINKING_EFFORT_OPTIONS.map((opt) => {
                  const selected = form.thinkingEffort === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      title={opt.hint}
                      onClick={() =>
                        setForm((prev) =>
                          prev ? { ...prev, thinkingEffort: opt.value } : prev,
                        )
                      }
                      className="cursor-pointer px-2 py-1.5 text-[11.5px] font-semibold transition-all duration-150"
                      style={{
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: selected ? 'var(--accent)' : 'transparent',
                        color: selected ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <p className="m-0 text-[11px] leading-relaxed text-[var(--text-muted)]">
                智能省流会自动在分段提炼关闭冗余思考，目标启用专属 Skill 时自动升档深度思考；仅对 DeepSeek 等思考型模型生效，其他模型自动兼容。
              </p>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-[length:var(--font-size-xs)] text-[var(--text-secondary)] select-none">
            <input
              type="checkbox"
              checked={form.activateOnSave}
              onChange={(e) =>
                setForm((prev) =>
                  prev ? { ...prev, activateOnSave: e.target.checked } : prev,
                )
              }
              className="h-4 w-4 cursor-pointer"
              style={{ accentColor: 'var(--accent)' }}
            />
            <span>保存后设为当前激活的大模型配置</span>
          </label>

          {/* 表单校验提示 */}
          {formError && (
            <div
              role="alert"
              className="flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
              style={{
                backgroundColor: 'var(--status-bad-soft)',
                border: '1px solid var(--status-bad-border)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--status-bad)',
              }}
            >
              <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={2} />
              <span>{formError}</span>
            </div>
          )}

          {/* 表单连通性测试结果条 */}
          {formTestResult && (
            <div
              className="flex items-start gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
              style={{
                backgroundColor: formTestResult.ok
                  ? 'var(--status-on-soft)'
                  : 'var(--status-bad-soft)',
                border: `1px solid ${
                  formTestResult.ok ? 'var(--status-on-border)' : 'var(--status-bad-border)'
                }`,
                borderRadius: 'var(--radius-sm)',
                color: formTestResult.ok ? 'var(--status-on)' : 'var(--status-bad)',
              }}
            >
              {formTestResult.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
              ) : (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
              )}
              <div className="min-w-0 leading-relaxed">
                <div className="font-semibold">
                  {formTestResult.ok
                    ? `连接成功 · ${formTestResult.latency_ms}ms`
                    : '连接未通过'}
                </div>
                <div className="text-[var(--text-secondary)]">{formTestResult.message}</div>
              </div>
            </div>
          )}

          {/* 表单操作按钮 */}
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 pt-3"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            <button
              type="button"
              disabled={formTesting || busy || !backendOnline}
              onClick={() => void handleTestForm()}
              className="flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-wait disabled:opacity-55"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-primary)',
              }}
            >
              {formTesting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
              ) : (
                <Zap className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
              )}
              <span>{formTesting ? '正在测试连接…' : '测试连接'}</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setForm(null);
                  setFormError(null);
                  setFormTestResult(null);
                }}
                className="cursor-pointer px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-secondary)',
                }}
              >
                取消
              </button>

              <button
                type="submit"
                disabled={busy || !backendOnline}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-55"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-on-accent)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                {busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
                )}
                <span>{busy ? '正在保存…' : '保存配置'}</span>
              </button>
            </div>
          </div>
        </form>
      )}

      {/* 区块 3：已保存的多厂商配置列表 */}
      <section aria-labelledby="llm-profiles-heading">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3
              id="llm-profiles-heading"
              className="m-0 flex items-center gap-2 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
            >
              <Server className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              <span>已保存的模型配置（{profiles.length}）</span>
            </h3>
            <p className="mt-1 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
              可同时保存多家云端或本地模型配置，随时一键切换激活与测速。
            </p>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => openCreateForm()}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:opacity-55"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2.3} />
            <span>新建配置</span>
          </button>
        </div>

        {profiles.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center gap-3 px-5 py-8 text-center"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px dashed var(--border-default)',
              borderRadius: 'var(--radius-lg)',
            }}
          >
            <span
              className="flex h-10 w-10 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <Cpu className="h-5 w-5" strokeWidth={1.85} />
            </span>
            <div className="max-w-md space-y-1">
              <div className="text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                尚未添加大模型配置
              </div>
              <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
                不配置模型也能安心使用专注计时、学习日历与统计分析；如需开启 AI 增压能力，可点击下方快速选用主流预设。
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              {PROVIDER_PRESETS.slice(0, 5).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => openCreateForm(preset)}
                  className="shrink-0 cursor-pointer whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-pill)',
                    color: 'var(--text-primary)',
                  }}
                >
                  + {preset.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {profiles.map((profile) => {
              const isActive = profile.id === activeProfileId;
              const keyless = isKeylessProvider(profile.provider);
              const isTesting = testingProfileId === profile.id;
              const testRes = cardTestResults[profile.id];
              const isConfirmingDelete = confirmDeleteId === profile.id;

              return (
                <div
                  key={profile.id}
                  className="flex flex-col gap-3 p-3.5 transition-colors"
                  style={{
                    backgroundColor: isActive
                      ? 'var(--accent-soft)'
                      : 'var(--bg-surface-subtle)',
                    border: `1.5px solid ${
                      isActive ? 'var(--accent)' : 'var(--border-subtle)'
                    }`,
                    borderRadius: 'var(--radius-md)',
                  }}
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-1.5">
                      {/* 名称 + 渠道 + 激活态 */}
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                          {profile.name || profile.id}
                        </span>

                        <span
                          className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {getProviderBadgeLabel(profile.provider)}
                        </span>

                        {profile.thinking_effort && profile.thinking_effort !== 'auto' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--accent-border)',
                              color: 'var(--accent)',
                            }}
                          >
                            <Brain className="h-3 w-3" strokeWidth={2} />
                            <span>思考：{getThinkingEffortBadgeLabel(profile.thinking_effort)}</span>
                          </span>
                        )}

                        {isActive && (
                          <span
                            className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                            style={{
                              backgroundColor: 'var(--accent)',
                              color: 'var(--text-on-accent)',
                            }}
                          >
                            <Check className="h-3 w-3" strokeWidth={2.5} />
                            <span>当前激活</span>
                          </span>
                        )}
                      </div>

                      {/* 模型名与接口地址 */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-[family-name:var(--font-mono)] text-[11.5px] text-[var(--text-secondary)]">
                        <span className="text-[var(--text-primary)]">
                          {profile.model || '未指定模型'}
                        </span>
                        <span className="truncate text-[var(--text-muted)]">
                          {profile.base_url || '未填写接口地址'}
                        </span>
                      </div>

                      {/* 密钥状态徽标 */}
                      <div className="flex flex-wrap items-center gap-2">
                        {keyless ? (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--status-on-soft)',
                              color: 'var(--status-on)',
                            }}
                          >
                            <ShieldCheck className="h-3 w-3" strokeWidth={2} />
                            <span>本地运行 · 无需密钥</span>
                          </span>
                        ) : profile.has_api_key ? (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--status-on-soft)',
                              color: 'var(--status-on)',
                            }}
                          >
                            <KeyRound className="h-3 w-3" strokeWidth={2} />
                            <span>
                              已保存密钥（
                              <code className="font-[family-name:var(--font-mono)]">
                                {profile.api_key_masked}
                              </code>
                              ）
                            </span>
                          </span>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--status-off-soft)',
                              color: 'var(--status-off)',
                            }}
                          >
                            <AlertCircle className="h-3 w-3" strokeWidth={2} />
                            <span>待填写 API Key</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 卡片操作按钮组 */}
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {!isActive ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleActivateProfile(profile.id)}
                          className="cursor-pointer px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--accent)',
                            color: 'var(--text-on-accent)',
                            borderRadius: 'var(--radius-sm)',
                          }}
                        >
                          设为激活
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleActivateProfile('')}
                          title="停用当前配置并切回离线模式"
                          className="flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border-default)',
                            borderRadius: 'var(--radius-sm)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <PowerOff className="h-3 w-3" strokeWidth={2} />
                          <span>停用</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={isTesting || testingProfileId !== null || formTesting || !backendOnline}
                        onClick={() => void handleTestCard(profile)}
                        className="flex cursor-pointer items-center gap-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-wait disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-sm)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {isTesting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                        ) : (
                          <Zap className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                        )}
                        <span>{isTesting ? '测速中…' : '测速'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openEditForm(profile)}
                        aria-label={`编辑配置 ${profile.name || profile.id}`}
                        className="flex h-8 w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-sm)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" strokeWidth={2} />
                      </button>

                      {isConfirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeleteProfile(profile.id)}
                            className="cursor-pointer px-2.5 py-1.5 text-[11.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                            style={{
                              backgroundColor: 'var(--status-bad)',
                              color: 'var(--text-on-accent)',
                              borderRadius: 'var(--radius-sm)',
                            }}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                            className="cursor-pointer px-2 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(profile.id)}
                          aria-label={`删除配置 ${profile.name || profile.id}`}
                          className="flex h-8 w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--status-bad-soft)] disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border-default)',
                            borderRadius: 'var(--radius-sm)',
                            color: 'var(--status-bad)',
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 单卡测速结果内嵌条 */}
                  {testRes && (
                    <div
                      className="flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
                      style={{
                        backgroundColor: testRes.ok
                          ? 'var(--status-on-soft)'
                          : 'var(--status-bad-soft)',
                        border: `1px solid ${
                          testRes.ok ? 'var(--status-on-border)' : 'var(--status-bad-border)'
                        }`,
                        borderRadius: 'var(--radius-sm)',
                        color: testRes.ok ? 'var(--status-on)' : 'var(--status-bad)',
                      }}
                    >
                      {testRes.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      )}
                      <span className="min-w-0 truncate font-medium">
                        {testRes.ok
                          ? `连接成功 · ${testRes.latency_ms}ms`
                          : testRes.message}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
