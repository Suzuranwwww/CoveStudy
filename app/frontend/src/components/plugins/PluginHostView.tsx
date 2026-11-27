/**
 * 强沙箱 MOD 宿主容器与 `postMessage` SDK v1.1 桥接器（PluginHostView）。
 *
 * 安全红线：
 * 1. `<iframe sandbox="allow-scripts">` 严格禁止 `allow-same-origin` / `allow-top-navigation` / `allow-popups`；
 * 2. `message` 监听严格校验 `event.source === iframeRef.current?.contentWindow` 与 `channel === 'ai-study-mod'`；
 * 3. 每次业务调用逐条核验 `plugin.permissions`，未授权操作一律拒绝；
 * 4. `notes.list` 采用白名单字段脱敏，严禁向 MOD 暴露 `source_path` / `file_path` / `subtitle_path` 等本机路径；
 * 5. `ai.generateFlashcards` 严禁静默调用，必须先弹出宿主明示确认浮层，经用户点击确认后才发起真实 API 请求；
 * 6. 实时广播宿主 `getComputedStyle(document.documentElement)` 真实设计令牌，确保三套主题无缝融合。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Layers,
  Loader2,
  RefreshCw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp, type ToastVariant } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import {
  getPermissionMeta,
  getPluginIcon,
} from '@/components/plugins/pluginIcons';
import {
  AI_FLASHCARD_DECK_NAME_MAX,
  AI_FLASHCARD_MAX_CARDS_MAX,
  AI_FLASHCARD_MAX_CARDS_MIN,
  AI_FLASHCARD_SOURCE_MAX,
  AI_FLASHCARD_SOURCE_MIN,
  PLUGIN_STORAGE_MAX_BYTES,
  type AiFlashcardsGenerateIn,
  type FlashcardStyle,
  type PluginInfoOut,
  type PluginPermission,
  type ReasoningEffortLevel,
  type ResourceNoteOut,
  type ResourceOut,
} from '@/types/api';

const MOD_CHANNEL = 'ai-study-mod';
const UNAUTHORIZED_ERROR = '该 MOD 未声明此权限或操作不受支持';
const CANCELLED_AI_ERROR = '已取消 API 拆卡';
const MAX_TOAST_CHARS = 120;
const MAX_CLIPBOARD_CHARS = 32000;
const ALLOWED_TOAST_VARIANTS = new Set<ToastVariant>(['info', 'success', 'warning', 'error']);
const ALLOWED_CARD_STYLES = new Set<FlashcardStyle>(['mixed', 'qa', 'choice']);
const ALLOWED_REASONING_EFFORTS = new Set<ReasoningEffortLevel>([
  'auto',
  'none',
  'low',
  'high',
  'max',
]);

const CARD_STYLE_LABELS: Record<FlashcardStyle, string> = {
  mixed: '混合题型（问答 + 四选一）',
  qa: '纯问答卡',
  choice: '四选一选择卡',
};

/** 向沙箱 MOD 广播的宿主 CSS 设计令牌清单（同时补充 `--bg-app` 作为 `--bg-canvas` 别名）。 */
const THEME_TOKEN_NAMES = [
  '--bg-canvas',
  '--bg-sidebar',
  '--bg-surface',
  '--bg-surface-elevated',
  '--bg-surface-subtle',
  '--bg-hover',
  '--bg-active',
  '--bg-overlay',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--text-on-accent',
  '--accent',
  '--accent-hover',
  '--accent-soft',
  '--accent-border',
  '--accent-ring',
  '--warm-wood',
  '--warm-wood-soft',
  '--border-subtle',
  '--border-default',
  '--border-strong',
  '--surface-highlight',
  '--shadow-xs',
  '--shadow-sm',
  '--shadow-md',
  '--shadow-lg',
  '--radius-xs',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-xl',
  '--radius-pill',
  '--ease-out',
  '--status-on',
  '--status-on-soft',
  '--status-on-border',
  '--status-off',
  '--status-off-soft',
  '--status-off-border',
  '--status-bad',
  '--status-bad-soft',
  '--status-bad-border',
  '--status-idle',
  '--status-idle-soft',
  '--status-idle-border',
  '--font-sans',
  '--font-mono',
  '--font-size-xs',
  '--font-size-sm',
  '--font-size-base',
  '--font-size-title',
  '--font-scale',
  '--scrollbar-thumb',
  '--scrollbar-thumb-hover',
] as const;

export interface PluginHostViewProps {
  plugin: PluginInfoOut;
}

interface ThemeSnapshot {
  theme: string;
  density: string;
  fontScale: string;
  colorScheme: string;
  vars: Record<string, string>;
}

interface PendingAiFlashcardRequest {
  id: number;
  modName: string;
  sourceChars: number;
  deckName: string;
  cardStyle: FlashcardStyle;
  maxCards: number;
  apiPayload: AiFlashcardsGenerateIn;
  status: 'confirming' | 'running';
  replied: boolean;
  reply: (ok: boolean, dataOrError?: unknown) => void;
}

/** 从文档根节点实时读取已解析的宿主设计令牌快照。 */
function collectThemeSnapshot(
  theme: string,
  density: string,
  fontScale: string,
): ThemeSnapshot {
  const computed = window.getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};

  for (const token of THEME_TOKEN_NAMES) {
    const val = computed.getPropertyValue(token).trim();
    if (val) {
      vars[token] = val;
    }
  }

  // 同时下发 `--bg-app` 作为 `--bg-canvas` 别名，兼容按契约命名的社区 MOD
  if (vars['--bg-canvas']) {
    vars['--bg-app'] = vars['--bg-canvas'];
  }

  const rawScheme = computed.colorScheme?.trim();
  const colorScheme =
    rawScheme === 'dark' || rawScheme === 'light'
      ? rawScheme
      : theme === 'quiet-dark'
        ? 'dark'
        : 'light';

  return {
    theme,
    density,
    fontScale,
    colorScheme,
    vars,
  };
}

/** 校验对象是否为可序列化的纯 JSON 对象（排除 null 与数组）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 由宿主安全写入系统剪贴板（优先 Clipboard API，失败回落隐藏 textarea + execCommand 确保 WebView2 稳定）。 */
async function writeTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 沙箱焦点或 WebView2 权限受限时自动回落传统选区复制
    }
  }

  const prevFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
    if (prevFocused && document.contains(prevFocused)) {
      try {
        prevFocused.focus({ preventScroll: true });
      } catch {
        // 忽略焦点还原失败
      }
    }
  }
  return copied;
}

/** 对学习资料对象执行白名单脱敏，强制剔除 `source_path` / `file_path` / `subtitle_path` 等本机路径。 */
function sanitizeResourceForMod(resource: ResourceOut) {
  return {
    id: resource.id,
    goal_id: resource.goal_id,
    goal_title: resource.goal_title,
    goal_color: resource.goal_color,
    resource_type: resource.resource_type,
    title: resource.title,
    progress_value: resource.progress_value,
    total_value: resource.total_value,
    has_subtitle: resource.has_subtitle,
    note_count: resource.note_count,
    last_opened_at: resource.last_opened_at,
    created_at: resource.created_at,
    updated_at: resource.updated_at,
  };
}

/** 将资料笔记与已脱敏资料摘要合并，便于 MOD 按来源与目标组织内容。 */
function sanitizeNoteForMod(note: ResourceNoteOut, resource: ResourceOut) {
  return {
    id: note.id,
    resource_id: note.resource_id,
    resource_title: resource.title,
    resource_type: resource.resource_type,
    goal_id: note.goal_id ?? resource.goal_id,
    goal_title: resource.goal_title,
    anchor_type: note.anchor_type,
    anchor_value: note.anchor_value,
    anchor_label: note.anchor_label,
    content: note.content,
    quote_text: note.quote_text,
    created_at: note.created_at,
    updated_at: note.updated_at,
  };
}

export function PluginHostView({ plugin }: PluginHostViewProps) {
  const { openSettings, showToast } = useApp();
  const { theme, density, fontScale, accent } = useTheme();

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);
  const [iframeLoaded, setIframeLoaded] = useState<boolean>(false);

  const [pendingAiReq, setPendingAiReq] = useState<PendingAiFlashcardRequest | null>(null);
  const pendingAiRef = useRef<PendingAiFlashcardRequest | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiSeqRef = useRef<number>(0);

  const pluginRef = useRef<PluginInfoOut>(plugin);
  pluginRef.current = plugin;

  const themeRef = useRef({ theme, density, fontScale });
  themeRef.current = { theme, density, fontScale };

  const permissionSet = useMemo(
    () => new Set<string>(plugin.permissions),
    [plugin.permissions],
  );
  const permissionSetRef = useRef<Set<string>>(permissionSet);
  permissionSetRef.current = permissionSet;

  const PluginIcon = getPluginIcon(plugin.icon);

  /** 取消当前待确认或执行中的 AI 拆卡请求并立即回传取消态。 */
  const cancelPendingAiRequest = useCallback((errorMsg = CANCELLED_AI_ERROR) => {
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    const current = pendingAiRef.current;
    pendingAiRef.current = null;
    setPendingAiReq(null);
    if (current && !current.replied) {
      current.replied = true;
      current.reply(false, errorMsg);
    }
  }, []);

  /** 用户点击「确认调用 API 拆卡」后，才真正发起 `/api/ai/generate-flashcards` 请求。 */
  const confirmPendingAiRequest = useCallback(async () => {
    const current = pendingAiRef.current;
    if (!current || current.status !== 'confirming') return;

    current.status = 'running';
    setPendingAiReq({ ...current });

    const controller = new AbortController();
    aiAbortRef.current = controller;

    try {
      const result = await api.aiGenerateFlashcards(current.apiPayload, controller.signal);
      if (pendingAiRef.current?.id !== current.id) {
        return;
      }
      aiAbortRef.current = null;
      pendingAiRef.current = null;
      setPendingAiReq(null);
      if (!current.replied) {
        current.replied = true;
        current.reply(true, {
          cards: result.cards,
          total_tokens: result.total_tokens,
          latency_ms: result.latency_ms,
        });
      }
    } catch (error) {
      if (pendingAiRef.current?.id !== current.id) {
        return;
      }
      aiAbortRef.current = null;
      pendingAiRef.current = null;
      setPendingAiReq(null);

      const isAborted = error instanceof DOMException && error.name === 'AbortError';
      if (!current.replied) {
        current.replied = true;
        current.reply(
          false,
          isAborted
            ? CANCELLED_AI_ERROR
            : getFriendlyErrorMessage(error, 'AI 拆卡请求未能完成，请检查模型配置后重试'),
        );
      }
    }
  }, []);

  // 确认浮层打开时支持按 Esc 一键取消
  useEffect(() => {
    if (!pendingAiReq) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelPendingAiRequest(CANCELLED_AI_ERROR);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pendingAiReq, cancelPendingAiRequest]);

  // 切换 MOD 或卸载组件时自动清理待确认 / 进行中的拆卡请求
  useEffect(() => {
    return () => {
      cancelPendingAiRequest(CANCELLED_AI_ERROR);
    };
  }, [plugin.id, cancelPendingAiRequest]);

  /** 向当前沙箱 iframe 推送实时设计令牌快照（不透明源 `null` 下目标源必须为 `*`）。 */
  const pushThemeToIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const snapshot = collectThemeSnapshot(
      themeRef.current.theme,
      themeRef.current.density,
      themeRef.current.fontScale,
    );
    win.postMessage(
      {
        channel: MOD_CHANNEL,
        type: 'theme-change',
        theme: snapshot.theme,
        density: snapshot.density,
        fontScale: snapshot.fontScale,
        colorScheme: snapshot.colorScheme,
        vars: snapshot.vars,
      },
      '*',
    );
  }, []);

  // 主题、密度、字号或强调色变更时，在 DOM 属性落盘后的下一帧自动广播最新设计令牌
  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      pushThemeToIframe();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [theme, density, fontScale, accent, pushThemeToIframe]);

  // 额外监听 <html> 属性变化（覆盖自定义 CSS 或外部覆写场景）
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      window.requestAnimationFrame(() => {
        pushThemeToIframe();
      });
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-density', 'data-font-scale', 'style'],
    });
    return () => observer.disconnect();
  }, [pushThemeToIframe]);

  // 注册严格的 postMessage SDK v1.1 宿主桥接器
  useEffect(() => {
    let active = true;

    const handleMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      // 铁律：只响应当前挂载沙箱 iframe 发出的消息
      if (!iframeWindow || event.source !== iframeWindow) return;

      const raw = event.data;
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as {
        channel?: unknown;
        requestId?: unknown;
        action?: unknown;
        payload?: unknown;
      };
      if (msg.channel !== MOD_CHANNEL) return;
      if (typeof msg.action !== 'string') return;

      const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
      const payload = isPlainObject(msg.payload) ? msg.payload : {};
      const currentPlugin = pluginRef.current;

      const postReply = (ok: boolean, dataOrError?: unknown) => {
        if (!active) return;
        const target = iframeRef.current?.contentWindow;
        if (!target || target !== iframeWindow || !requestId) return;
        if (ok) {
          target.postMessage(
            {
              channel: MOD_CHANNEL,
              requestId,
              ok: true,
              data: dataOrError,
            },
            '*',
          );
        } else {
          target.postMessage(
            {
              channel: MOD_CHANNEL,
              requestId,
              ok: false,
              error:
                typeof dataOrError === 'string' && dataOrError.trim()
                  ? dataOrError
                  : UNAUTHORIZED_ERROR,
            },
            '*',
          );
        }
      };

      const hasPermission = (perm: PluginPermission): boolean =>
        permissionSetRef.current.has(perm);

      const dispatch = async () => {
        try {
          switch (msg.action) {
            case 'ready':
            case 'getTheme': {
              const snapshot = collectThemeSnapshot(
                themeRef.current.theme,
                themeRef.current.density,
                themeRef.current.fontScale,
              );
              postReply(true, {
                theme: snapshot.theme,
                density: snapshot.density,
                fontScale: snapshot.fontScale,
                colorScheme: snapshot.colorScheme,
                vars: snapshot.vars,
                plugin: {
                  id: currentPlugin.id,
                  name: currentPlugin.name,
                  version: currentPlugin.version,
                },
              });
              // 同步广播一次 theme-change，方便只监听推送事件的社区 MOD
              pushThemeToIframe();
              return;
            }

            case 'storage.get': {
              if (!hasPermission('storage')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const res = await api.getPluginStorage(currentPlugin.id);
              postReply(true, res.data);
              return;
            }

            case 'storage.set': {
              if (!hasPermission('storage')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const nextData = payload.data;
              if (!isPlainObject(nextData)) {
                postReply(false, '存储数据必须是合法的 JSON 对象');
                return;
              }
              const encodedBytes = new TextEncoder().encode(
                JSON.stringify(nextData),
              ).length;
              if (encodedBytes > PLUGIN_STORAGE_MAX_BYTES) {
                postReply(false, '存储数据超出 2 MB 上限，请精简后再保存');
                return;
              }
              const saved = await api.savePluginStorage(currentPlugin.id, {
                data: nextData,
              });
              postReply(true, { size_bytes: saved.size_bytes });
              return;
            }

            case 'goals.list': {
              if (!hasPermission('read:goals')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const goals = await api.getGoals('all');
              postReply(true, goals);
              return;
            }

            case 'reflections.list': {
              if (!hasPermission('read:reflections')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const reflections = await api.getReflections({ limit: 200 });
              postReply(true, reflections);
              return;
            }

            case 'notes.list': {
              if (!hasPermission('read:notes')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const allResources = await api.getResources();
              const withNotes = allResources.filter((item) => item.note_count > 0);
              const selected = (withNotes.length > 0 ? withNotes : allResources).slice(0, 30);

              const noteResults = await Promise.allSettled(
                selected.map((res) => api.getResourceNotes(res.id)),
              );

              const sanitizedResources = selected.map(sanitizeResourceForMod);
              const sanitizedNotes: ReturnType<typeof sanitizeNoteForMod>[] = [];

              noteResults.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                  const res = selected[index];
                  for (const note of result.value) {
                    sanitizedNotes.push(sanitizeNoteForMod(note, res));
                  }
                }
              });

              postReply(true, {
                resources: sanitizedResources,
                notes: sanitizedNotes,
              });
              return;
            }

            case 'toast.show': {
              if (!hasPermission('write:toast')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              const rawText =
                typeof payload.message === 'string' ? payload.message.trim() : '';
              if (!rawText) {
                postReply(false, '提示内容不能为空');
                return;
              }
              const truncated = Array.from(rawText)
                .slice(0, MAX_TOAST_CHARS)
                .join('');
              const rawVariant =
                typeof payload.variant === 'string' ? payload.variant : 'info';
              const safeVariant: ToastVariant = ALLOWED_TOAST_VARIANTS.has(
                rawVariant as ToastVariant,
              )
                ? (rawVariant as ToastVariant)
                : 'info';
              showToast(truncated, safeVariant);
              postReply(true, { shown: true });
              return;
            }

            case 'clipboard.write': {
              if (!hasPermission('clipboard:write')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              if (typeof payload.text !== 'string' || !payload.text.trim()) {
                postReply(false, '待复制文本不能为空');
                return;
              }
              if (payload.text.length > MAX_CLIPBOARD_CHARS) {
                postReply(
                  false,
                  `复制内容超出 ${MAX_CLIPBOARD_CHARS} 字上限，请精简或分段后重试`,
                );
                return;
              }
              const ok = await writeTextToClipboard(payload.text);
              if (!ok) {
                postReply(false, '写入系统剪贴板失败，请稍后重试');
                return;
              }
              postReply(true, { copied: true });
              return;
            }

            case 'ai.generateFlashcards': {
              if (!hasPermission('ai:flashcards')) {
                postReply(false, UNAUTHORIZED_ERROR);
                return;
              }
              if (pendingAiRef.current !== null) {
                postReply(
                  false,
                  '当前已有待确认或执行中的 AI 拆卡请求，请先完成或取消当前请求',
                );
                return;
              }

              const sourceText =
                typeof payload.source_text === 'string' ? payload.source_text.trim() : '';
              const sourceChars = Array.from(sourceText).length;
              if (sourceChars < AI_FLASHCARD_SOURCE_MIN) {
                postReply(
                  false,
                  `拆卡源文本至少需要 ${AI_FLASHCARD_SOURCE_MIN} 个字，请补充素材后再试`,
                );
                return;
              }
              if (sourceChars > AI_FLASHCARD_SOURCE_MAX) {
                postReply(
                  false,
                  `拆卡源文本不能超过 ${AI_FLASHCARD_SOURCE_MAX} 字，请分段拆解`,
                );
                return;
              }

              const deckName =
                typeof payload.deck_name === 'string'
                  ? payload.deck_name.trim().slice(0, AI_FLASHCARD_DECK_NAME_MAX)
                  : '';

              let cardStyle: FlashcardStyle = 'mixed';
              if (payload.card_style !== undefined && payload.card_style !== null) {
                if (
                  typeof payload.card_style !== 'string' ||
                  !ALLOWED_CARD_STYLES.has(payload.card_style as FlashcardStyle)
                ) {
                  postReply(false, '题型偏好仅支持 mixed、qa 或 choice');
                  return;
                }
                cardStyle = payload.card_style as FlashcardStyle;
              }

              let maxCards = 12;
              if (payload.max_cards !== undefined && payload.max_cards !== null) {
                const parsedMax = Number(payload.max_cards);
                if (
                  !Number.isFinite(parsedMax) ||
                  !Number.isInteger(parsedMax) ||
                  parsedMax < AI_FLASHCARD_MAX_CARDS_MIN ||
                  parsedMax > AI_FLASHCARD_MAX_CARDS_MAX
                ) {
                  postReply(
                    false,
                    `预计张数须为 ${AI_FLASHCARD_MAX_CARDS_MIN}~${AI_FLASHCARD_MAX_CARDS_MAX} 之间的整数`,
                  );
                  return;
                }
                maxCards = parsedMax;
              }

              let goalId: number | null = null;
              if (payload.goal_id !== undefined && payload.goal_id !== null) {
                const parsedGoal = Number(payload.goal_id);
                if (Number.isInteger(parsedGoal) && parsedGoal > 0) {
                  goalId = parsedGoal;
                }
              }

              let thinkingEffort: ReasoningEffortLevel | null = null;
              if (
                typeof payload.thinking_effort === 'string' &&
                ALLOWED_REASONING_EFFORTS.has(payload.thinking_effort as ReasoningEffortLevel)
              ) {
                thinkingEffort = payload.thinking_effort as ReasoningEffortLevel;
              }

              const apiPayload: AiFlashcardsGenerateIn = {
                source_text: sourceText,
                deck_name: deckName,
                card_style: cardStyle,
                max_cards: maxCards,
                goal_id: goalId,
                ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
              };

              // 安全铁律：只入队等待用户在宿主浮层明确点击确认，严禁静默发起请求
              aiSeqRef.current += 1;
              const reqEntry: PendingAiFlashcardRequest = {
                id: aiSeqRef.current,
                modName: currentPlugin.name || currentPlugin.id,
                sourceChars,
                deckName,
                cardStyle,
                maxCards,
                apiPayload,
                status: 'confirming',
                replied: false,
                reply: postReply,
              };
              pendingAiRef.current = reqEntry;
              setPendingAiReq(reqEntry);
              return;
            }

            default:
              postReply(false, UNAUTHORIZED_ERROR);
          }
        } catch (error) {
          postReply(false, getFriendlyErrorMessage(error, '扩展请求未能完成'));
        }
      };

      void dispatch();
    };

    window.addEventListener('message', handleMessage);
    return () => {
      active = false;
      window.removeEventListener('message', handleMessage);
    };
  }, [pushThemeToIframe, showToast]);

  const handleReload = () => {
    cancelPendingAiRequest(CANCELLED_AI_ERROR);
    setIframeLoaded(false);
    setReloadSeq((seq) => seq + 1);
  };

  const handleIframeLoad = () => {
    setIframeLoaded(true);
    pushThemeToIframe();
    // 二次兜底推送，避免内部 defer 脚本刚就绪时错过首帧推送
    window.setTimeout(() => {
      pushThemeToIframe();
    }, 60);
  };

  return (
    <div
      className="flex w-full flex-col gap-3"
      style={{
        height: 'calc(100vh - var(--topbar-height) - var(--space-page) * 2)',
        minHeight: '520px',
      }}
    >
      {/* 顶部紧凑宿主信息条 */}
      <div
        data-tour="mod-toolbar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 px-4 py-2.5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
          boxShadow: 'var(--shadow-xs)',
        }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className="flex h-7 w-7 shrink-0 items-center justify-center"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--accent)',
            }}
          >
            <PluginIcon className="h-4 w-4" strokeWidth={2} />
          </span>

          <span className="truncate text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
            {plugin.name}
          </span>

          {plugin.version && (
            <span
              className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              v{plugin.version}
            </span>
          )}

          <span
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--status-on-soft)',
              border: '1px solid var(--status-on-border)',
              color: 'var(--status-on)',
            }}
            title="运行于受限沙箱 iframe 中，禁止外网回传与越权访问"
          >
            <ShieldCheck className="h-3 w-3" strokeWidth={2} />
            <span>沙箱运行</span>
          </span>

          {/* 权限提示胶囊 */}
          {plugin.permissions.length > 0 && (
            <div className="hidden flex-wrap items-center gap-1 lg:flex">
              {plugin.permissions.map((perm) => {
                const meta = getPermissionMeta(perm);
                return (
                  <span
                    key={perm}
                    title={`${perm}：${meta.description}`}
                    className="whitespace-nowrap rounded-full px-2 py-0.5 text-[11px]"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {meta.label}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {/* 右侧操作按钮 */}
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={handleReload}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
            title="重新加载当前扩展页面（本地调试修改后立即生效）"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
            <span>重新加载</span>
          </button>

          <button
            type="button"
            onClick={() => openSettings('plugins')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
            title="打开偏好设置中的扩展 MOD 管理页"
          >
            <Settings2 className="h-3.5 w-3.5" strokeWidth={2} />
            <span>MOD 管理</span>
          </button>
        </div>
      </div>

      {/* 强沙箱 iframe 宿主舞台：严守 sandbox="allow-scripts" 单令牌铁律 */}
      <div
        data-tour="mod-stage"
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-lg)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        {!iframeLoaded && (
          <div
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-[length:var(--font-size-xs)]"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              color: 'var(--text-muted)',
            }}
          >
            正在加载沙箱扩展「{plugin.name}」…
          </div>
        )}

        {/* SDK v1.1 API 拆卡明示授权确认浮层（严禁静默调用大模型） */}
        {pendingAiReq && (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="ai-flashcards-confirm-title"
            className="absolute inset-0 z-30 flex items-center justify-center p-4"
            style={{
              backgroundColor: 'var(--bg-overlay)',
              backdropFilter: 'blur(4px)',
            }}
          >
            <div
              className="animate-modal-enter w-full max-w-md overflow-hidden"
              style={{
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-lg)',
                boxShadow: 'var(--shadow-lg)',
              }}
            >
              {/* 浮层头部 */}
              <div
                className="flex items-start justify-between gap-3 px-5 py-4"
                style={{ borderBottom: '1px solid var(--border-subtle)' }}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      borderRadius: 'var(--radius-md)',
                      color: 'var(--accent)',
                    }}
                  >
                    <Sparkles className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <div className="min-w-0">
                    <h3
                      id="ai-flashcards-confirm-title"
                      className="m-0 text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
                    >
                      API 拆卡授权确认
                    </h3>
                    <p className="mt-0.5 mb-0 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
                      扩展「{pendingAiReq.modName}」请求调用本机大模型拆解短闪卡
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => cancelPendingAiRequest(CANCELLED_AI_ERROR)}
                  className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label="取消 API 拆卡"
                >
                  <X className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>

              {/* 参数透明明细 */}
              <div className="space-y-3.5 px-5 py-4">
                <div className="grid grid-cols-2 gap-2.5">
                  <div
                    className="p-3"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <FileText className="h-3 w-3" strokeWidth={2} />
                      <span>源文本字数</span>
                    </div>
                    <div className="mt-1 font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                      {pendingAiReq.sourceChars.toLocaleString()} 字
                    </div>
                  </div>

                  <div
                    className="p-3"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <Layers className="h-3 w-3" strokeWidth={2} />
                      <span>目标卡组</span>
                    </div>
                    <div
                      className="mt-1 truncate text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]"
                      title={pendingAiReq.deckName || '默认卡组'}
                    >
                      {pendingAiReq.deckName || '默认卡组'}
                    </div>
                  </div>

                  <div
                    className="p-3"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <Sparkles className="h-3 w-3" strokeWidth={2} />
                      <span>预计生成张数</span>
                    </div>
                    <div className="mt-1 font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
                      最多 {pendingAiReq.maxCards} 张
                    </div>
                  </div>

                  <div
                    className="p-3"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-sm)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <SlidersHorizontal className="h-3 w-3" strokeWidth={2} />
                      <span>题型偏好</span>
                    </div>
                    <div className="mt-1 truncate text-[length:var(--font-size-xs)] font-semibold text-[var(--text-primary)]">
                      {CARD_STYLE_LABELS[pendingAiReq.cardStyle]}
                    </div>
                  </div>
                </div>

                {/* 计费与透明告知条 */}
                <div
                  className="flex items-start gap-2.5 px-3.5 py-2.5 text-[length:var(--font-size-xs)] leading-relaxed"
                  style={{
                    backgroundColor: 'var(--status-off-soft)',
                    border: '1px solid var(--status-off-border)',
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <ShieldAlert
                    className="mt-0.5 h-4 w-4 shrink-0"
                    style={{ color: 'var(--status-off)' }}
                    strokeWidth={2}
                  />
                  <span>
                    将发起 <strong>1 次</strong> 本机已配大模型 API 请求并透明记录实际 Token 消耗；点击取消或按 Esc 则零消耗。
                  </span>
                </div>
              </div>

              {/* 浮层底部按钮 */}
              <div
                className="flex items-center justify-end gap-2.5 px-5 py-3.5"
                style={{
                  backgroundColor: 'var(--bg-surface-subtle)',
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <button
                  type="button"
                  onClick={() => cancelPendingAiRequest(CANCELLED_AI_ERROR)}
                  className="shrink-0 cursor-pointer whitespace-nowrap px-3.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-sm)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {pendingAiReq.status === 'running' ? '中止请求' : '取消'}
                </button>

                <button
                  type="button"
                  disabled={pendingAiReq.status === 'running'}
                  onClick={() => void confirmPendingAiRequest()}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-70"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-on-accent)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  {pendingAiReq.status === 'running' ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                      <span>正在拆解短闪卡…</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>确认调用 API 拆卡</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        <iframe
          key={`${plugin.id}:${reloadSeq}`}
          ref={iframeRef}
          src={plugin.entry_url}
          sandbox="allow-scripts"
          title={plugin.name}
          onLoad={handleIframeLoad}
          className="block h-full w-full border-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
          }}
        />
      </div>
    </div>
  );
}
