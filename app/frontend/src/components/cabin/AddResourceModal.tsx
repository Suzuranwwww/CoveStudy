/**
 * 学习资料登记 / 编辑 / 重新定位弹窗（AddResourceModal）。
 *
 * 职责：
 * 1. 支持零拷贝导入本地视频（`.mp4/.m4v/.webm/.mov/.mkv/.ogg`）与本地 PDF（`.pdf`），
 *    在 PyWebView 桌面窗中一键拉起 Windows 原生文件选择框直取本地磁盘路径；
 * 2. 正式解锁第三类「网页课程（`web`）」登记与编辑：输入 `https://` 网址、课程标题与绑定目标，
 *    按域名自动拉取并匹配内置 5 套净化预设（或域名自定义覆盖），支持切换预设或关闭净化；
 * 3. 同时完整保留「手动粘贴完整路径」输入框，兼容开发态或普通浏览器模式；
 * 4. 支持一步绑定学习目标、可选指定外挂 `.srt/.vtt` 字幕及文件移动后的「重新定位路径」编辑态。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent, FormEvent } from 'react';
import {
  AlertCircle,
  Captions,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  FileText,
  Film,
  FolderOpen,
  Globe,
  HardDrive,
  Link2,
  Sparkles,
  Target,
  Upload,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useTheme } from '@/context/ThemeContext';
import { useDesktopWindow } from '@/utils/desktopBridge';
import {
  PURIFY_DOMAIN_CSS_MAX,
  type GoalOut,
  type PurifyPresetItemOut,
  type ResourceOut,
  type ResourceType,
} from '@/types/api';

export interface AddResourceModalProps {
  open: boolean;
  /** 非空时进入编辑 / 重新定位模式；为空时进入新增登记模式 */
  editingResource: ResourceOut | null;
  /** 新增模式下默认选中的资料类型 */
  defaultType?: ResourceType;
  goals: GoalOut[];
  onClose: () => void;
  onSaved: (saved: ResourceOut, isNew: boolean) => void;
}

const PRESET_NONE_VALUE = '__none__';
const PRESET_CUSTOM_VALUE = '__custom__';

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ogg']);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt']);

/** 内置净化预设对应的官方首页地址（点选预设时自动填入，已有自定义课链时不覆盖）。 */
const PRESET_HOMEPAGE_URLS: Record<string, string> = {
  'bilibili.com': 'https://www.bilibili.com',
  'icourse163.org': 'https://www.icourse163.org',
  'fenbi.com': 'https://www.fenbi.com',
  'youtube.com': 'https://www.youtube.com',
  'pan.quark.cn': 'https://pan.quark.cn',
  'sihaigongkao.com': 'https://www.sihaigongkao.com',
};

const PRESET_HOMEPAGE_SET = new Set(Object.values(PRESET_HOMEPAGE_URLS));

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i;

/** 提取本地路径的小写后缀（如 `.mp4`）。 */
function getFileExt(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** 提取本地路径的文件名用于友好提示。 */
function getFileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || filePath;
}

/**
 * 规范化网页课程地址：省略 `https://` 的裸域名自动补全 `https://`（本地 `localhost` 补 `http://`），
 * 同时严格拦截 `javascript:` / `file:` / `ftp:` / `data:` 等危险协议；非法返回空串。
 */
function normalizeWebUrlInput(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/^["']|["']$/g, '');
  if (!cleaned || /\s/.test(cleaned)) return '';

  const lower = cleaned.toLowerCase();
  let candidate: string;
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    candidate = cleaned;
  } else if (LOCAL_HOST_RE.test(cleaned)) {
    candidate = `http://${cleaned}`;
  } else if (EXPLICIT_SCHEME_RE.test(cleaned)) {
    return '';
  } else {
    candidate = `https://${cleaned}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    if (!host || (!host.includes('.') && host !== 'localhost')) return '';
    return candidate;
  } catch {
    return '';
  }
}

/** 从用户输入网址安全提取规范化域名（支持省略 `https://`、自动去 `www.` 与尾点），非法返回空串。 */
function extractNormalizedDomain(rawUrl: string): string {
  const normalized = normalizeWebUrlInput(rawUrl);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    return parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  } catch {
    return '';
  }
}

/** 按域名匹配最合适的内置净化预设（优先精确/子域匹配，其次域名自定义规则，最后回退通用阅读）。 */
function matchPresetForDomain(
  domain: string,
  presets: PurifyPresetItemOut[],
  customRules: Record<string, string>,
): {
  presetKey: string;
  presetName: string;
  css: string;
} | null {
  if (!domain) return null;

  // 1. 优先命中非 generic 内置预设（内置接口已在被覆盖时自动返回覆盖 CSS）
  const matchedBuiltin = presets.find(
    (item) =>
      item.domain !== 'generic' &&
      (domain === item.domain || domain.endsWith(`.${item.domain}`)),
  );
  if (matchedBuiltin) {
    return {
      presetKey: matchedBuiltin.domain,
      presetName: matchedBuiltin.has_custom_override
        ? `${matchedBuiltin.name}（已应用域名自定义规则）`
        : matchedBuiltin.name,
      css: matchedBuiltin.css,
    };
  }

  // 2. 命中非内置域名的持久化自定义规则
  const customDomain = Object.keys(customRules).find(
    (key) => domain === key || domain.endsWith(`.${key}`),
  );
  if (customDomain && customRules[customDomain]) {
    return {
      presetKey: PRESET_CUSTOM_VALUE,
      presetName: `已保存的域名规则（${customDomain}）`,
      css: customRules[customDomain],
    };
  }

  // 3. 兜底匹配通用文档 / 博客阅读净化模式
  const genericPreset = presets.find((item) => item.domain === 'generic');
  if (genericPreset) {
    return {
      presetKey: genericPreset.domain,
      presetName: genericPreset.name,
      css: genericPreset.css,
    };
  }

  return null;
}

export function AddResourceModal({
  open,
  editingResource,
  defaultType = 'video',
  goals,
  onClose,
  onSaved,
}: AddResourceModalProps) {
  const { fontScale } = useTheme();
  const { isFramelessDesktop, canPickLocalFile, pickLocalFile } = useDesktopWindow();

  const [resourceType, setResourceType] = useState<ResourceType>(defaultType);
  const [sourcePath, setSourcePath] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [goalId, setGoalId] = useState<string>('');
  const [subtitlePath, setSubtitlePath] = useState<string>('');

  // 网页课程净化预设与自定义 CSS
  const [purifyPresets, setPurifyPresets] = useState<PurifyPresetItemOut[]>([]);
  const [customRules, setCustomRules] = useState<Record<string, string>>({});
  const [presetsLoaded, setPresetsLoaded] = useState<boolean>(false);
  const [selectedPresetKey, setSelectedPresetKey] = useState<string>(PRESET_NONE_VALUE);
  const [purifyCss, setPurifyCss] = useState<string>('');
  const [matchedHint, setMatchedHint] = useState<string>('');
  const [userChosePreset, setUserChosePreset] = useState<boolean>(false);
  const [cssEditorExpanded, setCssEditorExpanded] = useState<boolean>(false);

  // 零拷贝拖放状态（PyWebView 桌面端直取磁盘完整路径）
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [dropHint, setDropHint] = useState<string | null>(null);
  const dragDepthRef = useRef<number>(0);

  const [pickingKind, setPickingKind] = useState<'main' | 'subtitle' | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // 打开弹窗时初始化表单
  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setCssEditorExpanded(false);
    setMatchedHint('');
    setDragActive(false);
    setDropHint(null);
    dragDepthRef.current = 0;
    if (editingResource) {
      setResourceType(editingResource.resource_type);
      setSourcePath(editingResource.source_path);
      setTitle(editingResource.title);
      setGoalId(editingResource.goal_id != null ? String(editingResource.goal_id) : '');
      setSubtitlePath(editingResource.subtitle_path || '');
      const existingCss = editingResource.purify_css || '';
      setPurifyCss(existingCss);
      setSelectedPresetKey(existingCss.trim() ? PRESET_CUSTOM_VALUE : PRESET_NONE_VALUE);
      setUserChosePreset(true);
    } else {
      setResourceType(defaultType);
      setSourcePath('');
      setTitle('');
      setGoalId('');
      setSubtitlePath('');
      setPurifyCss('');
      setSelectedPresetKey(PRESET_NONE_VALUE);
      setUserChosePreset(false);
    }
  }, [open, editingResource, defaultType]);

  // 切换到网页课程时拉取内置净化预设库（每次打开刷新一次，保证同步最新域名自定义规则）
  useEffect(() => {
    if (!open || resourceType !== 'web') return;
    let active = true;
    void api
      .getPurifyPresets()
      .then((res) => {
        if (!active) return;
        setPurifyPresets(res.presets);
        setCustomRules(res.custom_rules || {});
        setPresetsLoaded(true);
        // 编辑态若已有 CSS 正好等于某套预设，自动高亮该预设项
        if (editingResource && editingResource.resource_type === 'web') {
          const existing = (editingResource.purify_css || '').trim();
          if (!existing) {
            setSelectedPresetKey(PRESET_NONE_VALUE);
          } else {
            const exact = res.presets.find((p) => p.css.trim() === existing);
            setSelectedPresetKey(exact ? exact.domain : PRESET_CUSTOM_VALUE);
          }
        }
      })
      .catch(() => {
        if (!active) return;
        setPresetsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [open, resourceType, editingResource]);

  const normalizedWebDomain = useMemo(
    () => (resourceType === 'web' ? extractNormalizedDomain(sourcePath) : ''),
    [resourceType, sourcePath],
  );

  // 新增网页课程态：根据输入网址的域名自动匹配内置净化预设并默认启用其 CSS
  useEffect(() => {
    if (!open || editingResource || resourceType !== 'web' || !presetsLoaded) return;
    if (userChosePreset) return;

    if (!normalizedWebDomain) {
      setMatchedHint('');
      setSelectedPresetKey(PRESET_NONE_VALUE);
      setPurifyCss('');
      return;
    }

    const matched = matchPresetForDomain(normalizedWebDomain, purifyPresets, customRules);
    if (matched) {
      setSelectedPresetKey(matched.presetKey);
      setPurifyCss(matched.css);
      setMatchedHint(`已按域名 ${normalizedWebDomain} 自动匹配：${matched.presetName}`);
    }
  }, [
    customRules,
    editingResource,
    normalizedWebDomain,
    open,
    presetsLoaded,
    purifyPresets,
    resourceType,
    userChosePreset,
  ]);

  // 支持 ESC 关闭弹窗
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  // 统一处理零拷贝拖放得到的本地磁盘完整路径（支持视频 / PDF / 字幕单拖或同拖）
  const applyDroppedPaths = useCallback(
    (rawPaths: string[]) => {
      const cleanedPaths = rawPaths
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
      if (cleanedPaths.length === 0) return;

      let matchedVideo = '';
      let matchedPdf = '';
      let matchedSub = '';
      const unsupported: string[] = [];

      for (const fullPath of cleanedPaths) {
        const ext = getFileExt(fullPath);
        if (VIDEO_EXTS.has(ext) && !matchedVideo) {
          matchedVideo = fullPath;
        } else if (ext === '.pdf' && !matchedPdf) {
          matchedPdf = fullPath;
        } else if (SUBTITLE_EXTS.has(ext) && !matchedSub) {
          matchedSub = fullPath;
        } else {
          unsupported.push(getFileBasename(fullPath));
        }
      }

      const editing = Boolean(editingResource);
      const notes: string[] = [];

      if (editing) {
        if (resourceType === 'video') {
          if (matchedVideo) {
            setSourcePath(matchedVideo);
            notes.push(`视频：${getFileBasename(matchedVideo)}`);
          }
          if (matchedSub) {
            setSubtitlePath(matchedSub);
            notes.push(`字幕：${getFileBasename(matchedSub)}`);
          }
          if (!matchedVideo && !matchedSub) {
            setErrorMessage('编辑视频资料时，仅支持拖入视频（.mp4/.mkv/.mov/.webm/.m4v）或字幕（.srt/.vtt）文件');
            return;
          }
        } else if (resourceType === 'pdf') {
          if (matchedPdf) {
            setSourcePath(matchedPdf);
            notes.push(`PDF：${getFileBasename(matchedPdf)}`);
          } else {
            setErrorMessage('编辑 PDF 资料时，请拖入 .pdf 格式文件');
            return;
          }
        }
      } else {
        if (matchedVideo) {
          setResourceType('video');
          setSourcePath(matchedVideo);
          notes.push(`视频：${getFileBasename(matchedVideo)}`);
          if (matchedSub) {
            setSubtitlePath(matchedSub);
            notes.push(`字幕：${getFileBasename(matchedSub)}`);
          }
        } else if (matchedPdf) {
          setResourceType('pdf');
          setSourcePath(matchedPdf);
          notes.push(`PDF：${getFileBasename(matchedPdf)}`);
        } else if (matchedSub) {
          setResourceType('video');
          setSubtitlePath(matchedSub);
          notes.push(`字幕：${getFileBasename(matchedSub)}`);
        } else {
          setErrorMessage(
            `暂不支持拖入的文件格式（${unsupported.slice(0, 2).join('、') || '未知格式'}），请拖入本地视频、PDF 或 .srt/.vtt 字幕`,
          );
          return;
        }
      }

      setErrorMessage(null);
      setDropHint(`已零拷贝识别拖放文件 · ${notes.join(' + ')}`);
    },
    [editingResource, resourceType],
  );

  // 弹窗打开且处于本地视频/PDF 模式时：监听桌面壳 `ai-study-file-drop` 并阻止 WebView2 意外跳转打开本地文件
  useEffect(() => {
    if (!open || resourceType === 'web') return;

    const onDesktopDrop = (event: Event) => {
      const detail = (event as CustomEvent<{ paths?: unknown }>).detail;
      const list = Array.isArray(detail?.paths)
        ? detail.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
      dragDepthRef.current = 0;
      setDragActive(false);
      if (list.length > 0) {
        applyDroppedPaths(list);
      }
    };

    const onWindowDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files')) {
        event.preventDefault();
      }
    };

    const onWindowDrop = (event: DragEvent) => {
      if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files')) {
        event.preventDefault();
        dragDepthRef.current = 0;
        setDragActive(false);
      }
    };

    window.addEventListener('ai-study-file-drop', onDesktopDrop);
    window.addEventListener('dragover', onWindowDragOver);
    window.addEventListener('drop', onWindowDrop);
    return () => {
      window.removeEventListener('ai-study-file-drop', onDesktopDrop);
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('drop', onWindowDrop);
    };
  }, [open, resourceType, applyDroppedPaths]);

  const handleZoneDragEnter = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }, []);

  const handleZoneDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    setDragActive(true);
  }, []);

  const handleZoneDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  }, []);

  const handleZoneDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      // 严禁调用 stopPropagation：必须让 drop 冒泡到 document，供 pywebview 解析 CoreWebView2File.Path！
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);

      // 桌面壳模式下由 pywebview 触发 `ai-study-file-drop` 携带完整磁盘路径
      if (isFramelessDesktop) {
        return;
      }

      // 普通浏览器降级：尝试读取纯文本路径，否则友好提示使用桌面客户端或手动粘贴路径
      const textData = (event.dataTransfer?.getData('text/plain') || '').trim();
      if (textData && (textData.includes('\\') || textData.startsWith('/'))) {
        applyDroppedPaths(textData.split(/\r?\n/));
        return;
      }
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) {
        setErrorMessage(
          `普通浏览器受安全策略限制无法直接读取「${files[0].name}」的完整磁盘路径，请在桌面客户端中拖放，或复制文件完整路径粘贴到下方输入框。`,
        );
      }
    },
    [applyDroppedPaths, isFramelessDesktop],
  );

  const handlePickMainFile = useCallback(async () => {
    if (resourceType === 'web') return;
    setPickingKind('main');
    setErrorMessage(null);
    try {
      const picked = await pickLocalFile(resourceType);
      if (picked) {
        setSourcePath(picked);
        setDropHint(null);
      }
    } finally {
      setPickingKind(null);
    }
  }, [pickLocalFile, resourceType]);

  const handlePickSubtitleFile = useCallback(async () => {
    setPickingKind('subtitle');
    setErrorMessage(null);
    try {
      const picked = await pickLocalFile('subtitle');
      if (picked) {
        setSubtitlePath(picked);
      }
    } finally {
      setPickingKind(null);
    }
  }, [pickLocalFile]);

  const handleSelectPreset = useCallback(
    (nextKey: string) => {
      setUserChosePreset(true);
      setSelectedPresetKey(nextKey);
      setMatchedHint('');
      if (nextKey === PRESET_NONE_VALUE) {
        setPurifyCss('');
        return;
      }
      const found = purifyPresets.find((item) => item.domain === nextKey);
      if (found) {
        setPurifyCss(found.css);
      }
      // 点选站点预设时：若网址栏为空或正处于其他预设官网地址，自动填入该平台官网（已有自定义课链时不覆盖）
      const homepage = PRESET_HOMEPAGE_URLS[nextKey];
      const currentTrimmed = sourcePath.trim();
      if (homepage && (!currentTrimmed || PRESET_HOMEPAGE_SET.has(currentTrimmed))) {
        setSourcePath(homepage);
        setErrorMessage(null);
        setMatchedHint(`已自动填入官网 ${homepage} 并应用对应净化规则`);
      }
    },
    [purifyPresets, sourcePath],
  );

  const handleSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      let cleanedPath = sourcePath.trim().replace(/^["']|["']$/g, '');
      if (!cleanedPath) {
        setErrorMessage(
          resourceType === 'web'
            ? '请输入网页课程地址（可省略 https://，或先在下方选平台预设自动填入官网）'
            : '请拖放文件、点击「选择本地文件」，或粘贴完整本地磁盘路径',
        );
        return;
      }

      if (resourceType === 'web') {
        const normalizedUrl = normalizeWebUrlInput(cleanedPath);
        if (!normalizedUrl) {
          setErrorMessage('请输入有效的网站地址（如 bilibili.com/video/...，已拦截本地文件与脚本协议）');
          return;
        }
        cleanedPath = normalizedUrl;
      }

      const parsedGoalId = goalId ? Number(goalId) : null;
      const cleanedSubtitle = subtitlePath.trim().replace(/^["']|["']$/g, '');
      const cleanedTitle = title.trim();
      const boundedCss = purifyCss.slice(0, PURIFY_DOMAIN_CSS_MAX);

      setSubmitting(true);
      setErrorMessage(null);
      try {
        if (editingResource) {
          const updated = await api.updateResource(editingResource.id, {
            source_path: cleanedPath,
            ...(cleanedTitle ? { title: cleanedTitle } : {}),
            goal_id: parsedGoalId,
            ...(resourceType === 'video' ? { subtitle_path: cleanedSubtitle } : {}),
            ...(resourceType === 'web' ? { purify_css: boundedCss } : {}),
            touch_opened: true,
          });
          onSaved(updated, false);
          onClose();
        } else {
          const created = await api.createResource({
            resource_type: resourceType,
            source_path: cleanedPath,
            title: cleanedTitle,
            goal_id: parsedGoalId,
            subtitle_path: resourceType === 'video' ? cleanedSubtitle : '',
            purify_css: resourceType === 'web' ? boundedCss : '',
          });
          onSaved(created, true);
          onClose();
        }
      } catch (error) {
        setErrorMessage(
          getFriendlyErrorMessage(
            error,
            resourceType === 'web'
              ? '保存网页课程失败，请检查网址与净化规则后重试'
              : '保存资料失败，请检查文件路径与后缀格式后重试',
          ),
        );
      } finally {
        setSubmitting(false);
      }
    },
    [
      editingResource,
      goalId,
      onClose,
      onSaved,
      purifyCss,
      resourceType,
      sourcePath,
      subtitlePath,
      title,
    ],
  );

  if (!open) return null;

  const isEditing = Boolean(editingResource);
  const isWeb = resourceType === 'web';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? '编辑学习资料' : '登记学习资料'}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'var(--bg-overlay)' }}
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className={`animate-modal-enter flex max-h-[90vh] w-full flex-col overflow-hidden ${
          fontScale === 'large' ? 'max-w-xl' : 'max-w-lg'
        }`}
        style={{
          borderRadius: 'var(--radius-lg)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div
          className="flex shrink-0 items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2.5">
            <div
              className="flex h-8 w-8 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              {isWeb ? (
                <Globe className="h-4 w-4" strokeWidth={2} />
              ) : resourceType === 'pdf' ? (
                <FileText className="h-4 w-4" strokeWidth={2} />
              ) : (
                <Film className="h-4 w-4" strokeWidth={2} />
              )}
            </div>
            <div>
              <h2 className="m-0 text-[length:var(--font-size-base)] font-semibold">
                {isEditing
                  ? isWeb
                    ? '编辑网页课程与净化规则'
                    : '编辑资料 / 重新定位本地文件'
                  : isWeb
                    ? '登记网页课程（学习版 Via）'
                    : '导入本地学习资料（零拷贝）'}
              </h2>
              <p className="m-0 text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-muted)' }}>
                {isWeb
                  ? '保存课程网址与专属净化 CSS，支持持久化登录态与双屏贴边伴学'
                  : '仅登记磁盘路径，不复制视频与 PDF，不占额外硬盘空间'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        {/* 表单主体 */}
        <form onSubmit={handleSubmit} className="flex flex-col gap-4 overflow-y-auto p-5">
          {/* 类型切换（仅新建时开放：正式解锁三类型） */}
          {!isEditing && (
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'video', label: '本地视频', icon: Film },
                  { id: 'pdf', label: '本地 PDF', icon: FileText },
                  { id: 'web', label: '网页课程', icon: Globe },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = resourceType === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setResourceType(item.id);
                      setErrorMessage(null);
                      setDropHint(null);
                      if (item.id === 'web') {
                        setUserChosePreset(false);
                      }
                    }}
                    className="inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-sm)] font-semibold transition-all"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                      border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                      color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    <Icon className="h-4 w-4 shrink-0" strokeWidth={2} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* 路径 / 网址输入 */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-start justify-between gap-3">
              <label
                htmlFor="cabin-source-path"
                className="flex min-w-0 flex-1 items-start gap-1.5 text-[length:var(--font-size-xs)] leading-snug font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {isWeb ? (
                  <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                ) : (
                  <HardDrive className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                )}
                <span className="min-w-0 break-words">
                  {isWeb
                    ? '网页课程地址（可省略 https://，自动补全）'
                    : resourceType === 'pdf'
                      ? '本地 PDF 文件路径（.pdf）'
                      : '本地视频文件路径（.mp4 / .webm / .mov / .mkv / .m4v）'}
                </span>
              </label>

              {!isWeb && canPickLocalFile && (
                <button
                  type="button"
                  disabled={pickingKind !== null}
                  onClick={() => void handlePickMainFile()}
                  className="cabin-tool-btn cabin-tool-btn-primary shrink-0 whitespace-nowrap"
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>{pickingKind === 'main' ? '正在打开…' : '选择本地文件'}</span>
                </button>
              )}
            </div>

            {!isWeb && (
              <div
                onDragEnter={handleZoneDragEnter}
                onDragOver={handleZoneDragOver}
                onDragLeave={handleZoneDragLeave}
                onDrop={handleZoneDrop}
                onClick={() => {
                  if (canPickLocalFile && pickingKind === null) {
                    void handlePickMainFile();
                  }
                }}
                role={canPickLocalFile ? 'button' : undefined}
                tabIndex={canPickLocalFile ? 0 : undefined}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && canPickLocalFile && pickingKind === null) {
                    e.preventDefault();
                    void handlePickMainFile();
                  }
                }}
                className={`flex items-center gap-3 px-3.5 py-2.5 transition-all ${
                  canPickLocalFile ? 'cursor-pointer' : ''
                }`}
                style={{
                  borderRadius: 'var(--radius-md)',
                  border: `1.5px dashed ${dragActive ? 'var(--accent)' : 'var(--border-default)'}`,
                  backgroundColor: dragActive ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                  color: dragActive ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: dragActive ? 'var(--bg-surface-elevated)' : 'var(--bg-surface)',
                    border: `1px solid ${dragActive ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color: 'var(--accent)',
                  }}
                >
                  <Upload className="h-4 w-4" strokeWidth={2} />
                </span>
                <div className="min-w-0 flex-1">
                  <p
                    className="m-0 text-[length:var(--font-size-xs)] font-semibold"
                    style={{ color: dragActive ? 'var(--accent)' : 'var(--text-primary)' }}
                  >
                    {dragActive
                      ? '松开鼠标即可零拷贝填入本地路径'
                      : resourceType === 'pdf'
                        ? '把本地 PDF 直接拖到这里'
                        : '把本地视频（或附带 .srt/.vtt 字幕）直接拖到这里'}
                  </p>
                  <p
                    className="m-0 mt-0.5 text-[11px]"
                    style={{ color: dragActive ? 'var(--accent)' : 'var(--text-muted)' }}
                  >
                    {canPickLocalFile
                      ? '也可点击此区域选择文件，或在下方手动粘贴完整路径（不复制原文件）'
                      : '桌面客户端支持原生拖放直取路径；普通浏览器请粘贴完整磁盘路径'}
                  </p>
                </div>
              </div>
            )}

            {!isWeb && dropHint && (
              <p
                className="m-0 flex items-center gap-1.5 text-[11px] font-medium"
                style={{ color: 'var(--status-on)' }}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span className="truncate">{dropHint}</span>
              </p>
            )}

            <input
              id="cabin-source-path"
              type="text"
              value={sourcePath}
              onChange={(e) => {
                setSourcePath(e.target.value);
                if (dropHint) setDropHint(null);
              }}
              placeholder={
                isWeb
                  ? '输入网址，如 bilibili.com/video/BV...（或在下方选平台预设自动填入官网）'
                  : canPickLocalFile
                    ? '拖入文件、点击「选择本地文件」，或直接粘贴完整本地磁盘路径'
                    : '请复制并粘贴本地文件的完整路径（支持自动去除首尾双引号）'
              }
              className="cabin-focus-ring w-full px-3 py-2 font-mono text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* 展示名称（可选） */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="cabin-resource-title"
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              课程 / 文档名称（可选）
            </label>
            <input
              id="cabin-resource-title"
              type="text"
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={isWeb ? '留空时自动取网站域名作为标题' : '留空时将自动使用文件名'}
              className="cabin-focus-ring w-full px-3 py-2 text-[length:var(--font-size-sm)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          {/* 绑定学习目标（可选，自动激活对应目标的 V1.6 专属 Skill） */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="cabin-goal-select"
              className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              <Target className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
              <span>关联学习目标（可选 · 助教将自动启用该目标的专属 Skill）</span>
            </label>
            <select
              id="cabin-goal-select"
              value={goalId}
              onChange={(e) => setGoalId(e.target.value)}
              className="cabin-focus-ring w-full px-3 py-2 text-[length:var(--font-size-sm)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <option value="">暂不绑定特定目标（自由学习）</option>
              {goals.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.title}
                </option>
              ))}
            </select>
          </div>

          {/* 网页净化预设自动匹配与规则选择（仅网页课程显示） */}
          {isWeb && (
            <div
              className="flex flex-col gap-2.5 p-3"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="cabin-purify-preset"
                  className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                  <span>网页净化预设（学习版 Via）</span>
                </label>

                <button
                  type="button"
                  onClick={() => setCssEditorExpanded((prev) => !prev)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-[11px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  <Code2 className="h-3 w-3" strokeWidth={2} />
                  <span>{cssEditorExpanded ? '收起 CSS' : '查看 / 编辑 CSS'}</span>
                  {cssEditorExpanded ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              </div>

              <select
                id="cabin-purify-preset"
                value={selectedPresetKey}
                onChange={(e) => handleSelectPreset(e.target.value)}
                className="cabin-focus-ring w-full px-3 py-2 text-[length:var(--font-size-xs)] font-medium"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value={PRESET_NONE_VALUE}>不启用净化（保留原始网页）</option>
                {purifyPresets.map((preset) => (
                  <option key={preset.domain} value={preset.domain}>
                    {preset.name}
                    {preset.has_custom_override ? '（含自定义覆盖）' : ''}
                  </option>
                ))}
                {selectedPresetKey === PRESET_CUSTOM_VALUE && (
                  <option value={PRESET_CUSTOM_VALUE}>自定义 CSS 净化规则</option>
                )}
              </select>

              {matchedHint && (
                <p
                  className="m-0 flex items-center gap-1.5 text-[11px] font-medium"
                  style={{ color: 'var(--accent)' }}
                >
                  <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span>{matchedHint}</span>
                </p>
              )}

              {cssEditorExpanded && (
                <div className="flex flex-col gap-1">
                  <textarea
                    rows={5}
                    maxLength={PURIFY_DOMAIN_CSS_MAX}
                    value={purifyCss}
                    onChange={(e) => {
                      setUserChosePreset(true);
                      setPurifyCss(e.target.value);
                      setSelectedPresetKey(
                        e.target.value.trim() ? PRESET_CUSTOM_VALUE : PRESET_NONE_VALUE,
                      );
                    }}
                    placeholder="留空即不注入净化 CSS；输入标准 CSS 隐藏推荐流、评论区与推广浮窗…"
                    className="cabin-focus-ring w-full resize-y px-2.5 py-2 font-mono text-[11px] leading-relaxed"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-elevated)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <span
                    className="self-end font-mono text-[10.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {purifyCss.length} / {PURIFY_DOMAIN_CSS_MAX}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* 外挂字幕（仅视频显示） */}
          {resourceType === 'video' && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <label
                  htmlFor="cabin-subtitle-path"
                  className="flex min-w-0 flex-1 items-start gap-1.5 text-[length:var(--font-size-xs)] leading-snug font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Captions className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="min-w-0 break-words">外挂字幕路径（可选 `.srt / .vtt`）</span>
                </label>

                {canPickLocalFile && (
                  <button
                    type="button"
                    disabled={pickingKind !== null}
                    onClick={() => void handlePickSubtitleFile()}
                    className="cabin-tool-btn shrink-0 whitespace-nowrap"
                  >
                    <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                    <span>{pickingKind === 'subtitle' ? '选择中…' : '选择字幕'}</span>
                  </button>
                )}
              </div>

              <input
                id="cabin-subtitle-path"
                type="text"
                value={subtitlePath}
                onChange={(e) => setSubtitlePath(e.target.value)}
                placeholder="留空时自动探测同目录同名 .vtt / .srt 字幕文件"
                className="cabin-focus-ring w-full px-3 py-2 font-mono text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          {/* 错误提示 */}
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
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
              <span className="leading-relaxed">{errorMessage}</span>
            </div>
          )}

          {/* 底部按钮 */}
          <div className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="cabin-tool-btn"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="cabin-tool-btn cabin-tool-btn-primary px-4"
            >
              <span>{submitting ? '正在校验并保存…' : isEditing ? '保存修改' : '登记并打开'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
