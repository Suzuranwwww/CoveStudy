/**
 * Phase 3 · 学习舱「网页课程 / 学习版 Via」净化控制台主舞台（WebCabinStage）。
 *
 * 职责：
 * 1. 网页课程概览卡：标题、规范化域名徽章、可复制网址与持久化登录态温和提示；
 * 2. 双主操作与实时联动：
 *    - 主按钮「左净化窗 + 右贴边伴学」（`alignWithDock: true`，一键零缝隙双屏）；
 *    - 次按钮「打开净化学习窗」（`alignWithDock: false`）；
 *    - 净化窗运行中实时状态条（绿色呼吸灯、跳集后真实 URL、置前/重载、关闭净化窗、一键抓取当前集网址记入笔记）；
 *    - 普通浏览器环境友好降级（说明提示 + 新标签页安全打开链接 + 记入笔记）；
 * 3. 实时净化规则控制台：
 *    - 一键「开启 / 暂停网页净化」开关（净化窗打开时无刷新热生效，绝不打断视频）；
 *    - 5 套内置净化预设一键切换胶囊（B站 / 中国大学 MOOC / 粉笔 / YouTube / 通用阅读）；
 *    - 可折叠自定义 CSS 规则编辑器（「保存并实时热更新」+ 可选「同时设为该域名全局默认」+「恢复内置默认」）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppWindow,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Columns2,
  Copy,
  ExternalLink,
  Globe,
  Info,
  Link2,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle,
  Zap,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import {
  useDesktopWindow,
  type PurifyWindowState,
} from '@/utils/desktopBridge';
import {
  PURIFY_DOMAIN_CSS_MAX,
  type PurifyPresetItemOut,
  type ResourceNoteOut,
  type ResourceOut,
} from '@/types/api';

export interface WebCabinStageProps {
  resource: ResourceOut;
  /** 资料净化 CSS 持久化更新后回传，保持左侧资料库与当前态同步 */
  onResourceUpdated: (updated: ResourceOut) => void;
  /** 抓取当前集网址一键记入笔记后的回调（同步右侧笔记列表并切至笔记页签） */
  onNoteCreated: (created: ResourceNoteOut) => void;
  /** 打开资料设置弹窗编辑网址与标题 */
  onEditResource: (resource: ResourceOut) => void;
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

const PURIFY_POLL_MS = 3000;

const PRESET_SHORT_LABELS: Record<string, string> = {
  'bilibili.com': 'B站',
  'icourse163.org': '中国大学 MOOC',
  'fenbi.com': '粉笔',
  'youtube.com': 'YouTube',
  generic: '通用阅读',
};

/** 安全提取规范化域名（小写、去 `www.` 与尾点）。 */
function normalizeWebDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  } catch {
    return '';
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 生成简洁的网页笔记锚点标签（≤ 60 字）。 */
function buildWebAnchorLabel(rawUrl: string, fallbackTitle: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./i, '');
    const p = parsed.searchParams.get('p');
    const segs = parsed.pathname.split('/').filter(Boolean);
    const tail = segs.length > 0 ? segs[segs.length - 1] : '';
    const parts = [host];
    if (p) {
      parts.push(`P${p}`);
    } else if (tail && tail.length <= 24) {
      parts.push(tail);
    }
    return parts.join(' · ').slice(0, 60);
  } catch {
    return (fallbackTitle.trim() || '网页课程').slice(0, 60);
  }
}

/** 按域名查找对应的内置预设。 */
function findMatchingPreset(
  domain: string,
  presets: PurifyPresetItemOut[],
): PurifyPresetItemOut | null {
  if (!presets.length) return null;
  if (domain) {
    const exact = presets.find(
      (item) =>
        item.domain !== 'generic' &&
        (domain === item.domain || domain.endsWith(`.${item.domain}`)),
    );
    if (exact) return exact;
  }
  return presets.find((item) => item.domain === 'generic') ?? presets[0] ?? null;
}

export function WebCabinStage({
  resource,
  onResourceUpdated,
  onNoteCreated,
  onEditResource,
  onToast,
}: WebCabinStageProps) {
  const {
    canPurifyWindow,
    openPurifyWindow,
    applyPurifyCss,
    closePurifyWindow,
    getPurifyWindowState,
  } = useDesktopWindow();

  const normalizedDomain = useMemo(
    () => normalizeWebDomain(resource.source_path),
    [resource.source_path],
  );
  const safeHref = isSafeHttpUrl(resource.source_path) ? resource.source_path.trim() : '';

  // 净化规则预设与编辑器状态
  const [presets, setPresets] = useState<PurifyPresetItemOut[]>([]);
  const [customRules, setCustomRules] = useState<Record<string, string>>({});
  const [loadingPresets, setLoadingPresets] = useState<boolean>(true);

  const [purifyEnabled, setPurifyEnabled] = useState<boolean>(
    Boolean(resource.purify_css.trim()),
  );
  const [draftCss, setDraftCss] = useState<string>(resource.purify_css || '');
  const [editorExpanded, setEditorExpanded] = useState<boolean>(false);
  const [saveAsDomainDefault, setSaveAsDomainDefault] = useState<boolean>(false);

  // 操作态
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [launchingMode, setLaunchingMode] = useState<'dual' | 'single' | 'reload' | null>(null);
  const [savingRule, setSavingRule] = useState<boolean>(false);
  const [resettingRule, setResettingRule] = useState<boolean>(false);
  const [capturingNote, setCapturingNote] = useState<boolean>(false);
  const [quickNoteText, setQuickNoteText] = useState<string>('');

  // 净化窗实时状态
  const [purifyState, setPurifyState] = useState<PurifyWindowState>({
    open: false,
    url: '',
    title: '',
    purify_enabled: false,
    resource_id: null,
  });

  // 切换网页资料时同步最新 CSS 与开关态
  useEffect(() => {
    const initialCss = resource.purify_css || '';
    setDraftCss(initialCss);
    setPurifyEnabled(Boolean(initialCss.trim()));
    setSaveAsDomainDefault(false);
    setQuickNoteText('');
  }, [resource.id, resource.purify_css]);

  const loadPurifyPresets = useCallback(async () => {
    setLoadingPresets(true);
    try {
      const res = await api.getPurifyPresets();
      setPresets(res.presets);
      setCustomRules(res.custom_rules || {});
      return res;
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '加载网页净化预设失败'), 'error');
      return null;
    } finally {
      setLoadingPresets(false);
    }
  }, [onToast]);

  useEffect(() => {
    void loadPurifyPresets();
  }, [loadPurifyPresets]);

  // 周期探测净化窗运行状态与最新跳集 URL
  const refreshPurifyState = useCallback(async () => {
    if (!canPurifyWindow) return null;
    const state = await getPurifyWindowState();
    setPurifyState(state);
    return state;
  }, [canPurifyWindow, getPurifyWindowState]);

  useEffect(() => {
    if (!canPurifyWindow) return;
    void refreshPurifyState();
    const timer = window.setInterval(() => {
      void refreshPurifyState();
    }, PURIFY_POLL_MS);
    const onFocus = () => {
      void refreshPurifyState();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [canPurifyWindow, refreshPurifyState]);

  const matchedPreset = useMemo(
    () => findMatchingPreset(normalizedDomain, presets),
    [normalizedDomain, presets],
  );

  // 当前草稿 CSS 命中的预设胶囊（用于胶囊激活态高亮）
  const activePresetDomain = useMemo(() => {
    const trimmed = draftCss.trim();
    if (!trimmed) return null;
    const found = presets.find((p) => p.css.trim() === trimmed);
    return found?.domain ?? null;
  }, [draftCss, presets]);

  const activePresetInfo = useMemo(
    () => presets.find((p) => p.domain === activePresetDomain) ?? matchedPreset,
    [activePresetDomain, matchedPreset, presets],
  );

  const hasDomainCustomRule = Boolean(normalizedDomain && customRules[normalizedDomain]);
  const hasUnsavedCss = draftCss !== (resource.purify_css || '');

  // ---------------- 1. 复制网址 ----------------

  const handleCopyUrl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(resource.source_path);
      setCopiedUrl(true);
      onToast('已复制网页课程地址', 'success');
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      onToast('无法自动复制，请选中网址后按 Ctrl+C 复制', 'info');
    }
  }, [onToast, resource.source_path]);

  // ---------------- 2. 打开 / 置前 / 关闭净化学习窗 ----------------

  const handleLaunchPurify = useCallback(
    async (alignWithDock: boolean, targetUrl?: string, modeTag: 'dual' | 'single' | 'reload' = alignWithDock ? 'dual' : 'single') => {
      if (!canPurifyWindow || launchingMode !== null) return;
      setLaunchingMode(modeTag);
      try {
        const cssToInject = purifyEnabled ? draftCss : '';
        const res = await openPurifyWindow({
          url: targetUrl || resource.source_path,
          title: resource.title,
          purifyCss: cssToInject,
          resourceId: resource.id,
          alignWithDock,
        });
        if (!res.ok) {
          onToast(res.error || '打开净化学习窗失败，请稍后重试', 'error');
          return;
        }
        setPurifyState({
          open: res.open,
          url: res.url,
          title: res.title,
          purify_enabled: res.purify_enabled,
          resource_id: res.resource_id,
        });
        if (alignWithDock) {
          onToast('已开启「左净化窗 + 右贴边伴学」双屏学习', 'success');
        } else if (modeTag === 'reload') {
          onToast('已置前并同步最新净化规则', 'success');
        } else {
          onToast('净化学习窗已打开（共享持久化登录态）', 'success');
        }
      } finally {
        setLaunchingMode(null);
      }
    },
    [
      canPurifyWindow,
      draftCss,
      launchingMode,
      onToast,
      openPurifyWindow,
      purifyEnabled,
      resource.id,
      resource.source_path,
      resource.title,
    ],
  );

  const handleClosePurify = useCallback(async () => {
    const res = await closePurifyWindow();
    setPurifyState((prev) => ({ ...prev, open: res.open, url: '', resource_id: null }));
    onToast('已关闭净化学习窗', 'info');
  }, [closePurifyWindow, onToast]);

  // ---------------- 3. 实时开关净化（无刷新热生效，绝不打断视频） ----------------

  const handleTogglePurifySwitch = useCallback(async () => {
    let nextCss = draftCss;
    const nextEnabled = !purifyEnabled;

    // 若用户原本规则为空，开启净化时自动套用最匹配的内置预设
    if (nextEnabled && !nextCss.trim() && matchedPreset) {
      nextCss = matchedPreset.css;
      setDraftCss(nextCss);
      try {
        const updated = await api.updateResource(resource.id, { purify_css: nextCss });
        onResourceUpdated(updated);
      } catch {
        // 即使持久化偶发失败也不阻断当次热开关
      }
    }

    setPurifyEnabled(nextEnabled);

    if (canPurifyWindow && purifyState.open) {
      const applied = await applyPurifyCss(nextEnabled ? nextCss : '');
      setPurifyState((prev) => ({
        ...prev,
        open: applied.open,
        purify_enabled: applied.purify_enabled,
      }));
      onToast(
        nextEnabled ? '已无刷新开启网页净化（视频播放不中断）' : '已暂停网页净化并还原原页面',
        'success',
      );
    } else {
      onToast(nextEnabled ? '已开启网页净化（打开净化窗后自动生效）' : '已暂停网页净化', 'info');
    }
  }, [
    applyPurifyCss,
    canPurifyWindow,
    draftCss,
    matchedPreset,
    onResourceUpdated,
    onToast,
    purifyEnabled,
    purifyState.open,
    resource.id,
  ]);

  // ---------------- 4. 一键切换 5 套内置净化预设 ----------------

  const handleSelectPresetPill = useCallback(
    async (preset: PurifyPresetItemOut) => {
      setDraftCss(preset.css);
      setPurifyEnabled(true);
      try {
        const updated = await api.updateResource(resource.id, { purify_css: preset.css });
        onResourceUpdated(updated);
        if (canPurifyWindow && purifyState.open) {
          const applied = await applyPurifyCss(preset.css);
          setPurifyState((prev) => ({
            ...prev,
            open: applied.open,
            purify_enabled: applied.purify_enabled,
          }));
          onToast(`已切换「${preset.name}」并实时热生效`, 'success');
        } else {
          onToast(`已应用「${preset.name}」`, 'success');
        }
      } catch (error) {
        onToast(getFriendlyErrorMessage(error, '保存净化预设失败'), 'error');
      }
    },
    [
      applyPurifyCss,
      canPurifyWindow,
      onResourceUpdated,
      onToast,
      purifyState.open,
      resource.id,
    ],
  );

  // ---------------- 5. 保存自定义 CSS 并实时热更新 / 恢复内置默认 ----------------

  const handleSaveCustomCss = useCallback(async () => {
    if (savingRule) return;
    const bounded = draftCss.slice(0, PURIFY_DOMAIN_CSS_MAX);
    setSavingRule(true);
    try {
      const updated = await api.updateResource(resource.id, { purify_css: bounded });
      onResourceUpdated(updated);

      const hasCss = Boolean(bounded.trim());
      setPurifyEnabled(hasCss);

      if (saveAsDomainDefault && normalizedDomain) {
        await api.savePurifyDomainRule(normalizedDomain, { css: bounded });
        await loadPurifyPresets();
      }

      if (canPurifyWindow && purifyState.open) {
        const applied = await applyPurifyCss(hasCss ? bounded : '');
        setPurifyState((prev) => ({
          ...prev,
          open: applied.open,
          purify_enabled: applied.purify_enabled,
        }));
        onToast(
          saveAsDomainDefault && normalizedDomain
            ? `已保存并设为 ${normalizedDomain} 全局默认，净化窗已无刷新热更新`
            : '净化规则已保存，并无刷新热更新至净化学习窗',
          'success',
        );
      } else {
        onToast(
          saveAsDomainDefault && normalizedDomain
            ? `已保存规则并设为 ${normalizedDomain} 全局默认`
            : '净化规则已保存',
          'success',
        );
      }
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '保存净化规则失败'), 'error');
    } finally {
      setSavingRule(false);
    }
  }, [
    applyPurifyCss,
    canPurifyWindow,
    draftCss,
    loadPurifyPresets,
    normalizedDomain,
    onResourceUpdated,
    onToast,
    purifyState.open,
    resource.id,
    saveAsDomainDefault,
    savingRule,
  ]);

  const handleRestoreBuiltinDefault = useCallback(async () => {
    if (resettingRule) return;
    setResettingRule(true);
    try {
      if (normalizedDomain && hasDomainCustomRule) {
        await api.savePurifyDomainRule(normalizedDomain, { css: '' });
      }
      const latest = await loadPurifyPresets();
      const freshList = latest?.presets ?? presets;
      const targetPreset = findMatchingPreset(normalizedDomain, freshList);
      const restoredCss = targetPreset?.css ?? '';

      setDraftCss(restoredCss);
      setPurifyEnabled(Boolean(restoredCss.trim()));
      setSaveAsDomainDefault(false);

      const updated = await api.updateResource(resource.id, { purify_css: restoredCss });
      onResourceUpdated(updated);

      if (canPurifyWindow && purifyState.open) {
        const applied = await applyPurifyCss(restoredCss);
        setPurifyState((prev) => ({
          ...prev,
          open: applied.open,
          purify_enabled: applied.purify_enabled,
        }));
      }
      onToast(
        targetPreset
          ? `已恢复内置默认规则（${targetPreset.name}）`
          : '已恢复默认净化规则',
        'success',
      );
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '恢复内置默认规则失败'), 'error');
    } finally {
      setResettingRule(false);
    }
  }, [
    applyPurifyCss,
    canPurifyWindow,
    hasDomainCustomRule,
    loadPurifyPresets,
    normalizedDomain,
    onResourceUpdated,
    onToast,
    presets,
    purifyState.open,
    resettingRule,
    resource.id,
  ]);

  // ---------------- 6. 一键抓取当前集网址记入笔记 ----------------

  const handleCaptureUrlToNote = useCallback(async () => {
    if (capturingNote) return;
    setCapturingNote(true);
    try {
      let targetUrl = resource.source_path;
      let targetTitle = resource.title;

      if (canPurifyWindow) {
        const fresh = await getPurifyWindowState();
        setPurifyState(fresh);
        if (fresh.open && fresh.url) {
          targetUrl = fresh.url;
          targetTitle = fresh.title || resource.title;
        }
      }

      const anchorLabel = buildWebAnchorLabel(targetUrl, targetTitle);
      const noteBody =
        quickNoteText.trim() || `网页课程进度记录：${anchorLabel}`;

      const created = await api.createResourceNote(resource.id, {
        content: noteBody,
        anchor_type: 'web',
        anchor_value: 0,
        anchor_label: anchorLabel,
        quote_text: targetUrl,
      });

      setQuickNoteText('');
      onNoteCreated(created);
      onToast(`已将当前网页（${anchorLabel}）记入笔记`, 'success');
    } catch (error) {
      onToast(getFriendlyErrorMessage(error, '记录网页笔记失败'), 'error');
    } finally {
      setCapturingNote(false);
    }
  }, [
    canPurifyWindow,
    capturingNote,
    getPurifyWindowState,
    onNoteCreated,
    onToast,
    quickNoteText,
    resource.id,
    resource.source_path,
    resource.title,
  ]);

  return (
    <div className="cabin-web-stage cabin-reveal">
      {/* ==================== 1. 网页课程概览卡 ==================== */}
      <section className="cabin-web-card flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div
              className="flex h-11 w-11 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <Globe className="h-5 w-5" strokeWidth={1.9} />
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  className="m-0 text-[length:var(--font-size-title)] font-bold leading-snug"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {resource.title}
                </h2>
                {normalizedDomain && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 font-mono text-[11px] font-semibold"
                    style={{
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Globe className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
                    <span>{normalizedDomain}</span>
                  </span>
                )}
                <span
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: purifyEnabled
                      ? 'var(--status-on-soft)'
                      : 'var(--bg-surface-subtle)',
                    border: `1px solid ${
                      purifyEnabled ? 'var(--status-on-border)' : 'var(--border-subtle)'
                    }`,
                    color: purifyEnabled ? 'var(--status-on)' : 'var(--text-muted)',
                  }}
                >
                  <Sparkles className="h-3 w-3" strokeWidth={2} />
                  <span>{purifyEnabled ? '净化规则就绪' : '净化已暂停'}</span>
                </span>
              </div>

              {/* 可复制网址条 */}
              <div
                className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <Link2
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--text-muted)' }}
                    strokeWidth={2}
                  />
                  <span
                    data-selectable="true"
                    className="truncate font-mono text-[length:var(--font-size-xs)]"
                    style={{ color: 'var(--text-secondary)' }}
                    title={resource.source_path}
                  >
                    {resource.source_path}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyUrl()}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    color: copiedUrl ? 'var(--status-on)' : 'var(--accent)',
                  }}
                >
                  {copiedUrl ? (
                    <Check className="h-3 w-3" strokeWidth={2.2} />
                  ) : (
                    <Copy className="h-3 w-3" strokeWidth={2} />
                  )}
                  <span>{copiedUrl ? '已复制' : '复制网址'}</span>
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onEditResource(resource)}
            className="cabin-tool-btn shrink-0"
            title="编辑网页课程标题、网址与绑定目标"
          >
            <Pencil className="h-3.5 w-3.5" strokeWidth={2} />
            <span>编辑课程</span>
          </button>
        </div>

        {/* 持久化登录态温和提示 */}
        <div
          className="flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent-soft)',
            border: '1px solid var(--accent-border)',
            color: 'var(--text-primary)',
          }}
        >
          <ShieldCheck
            className="h-4 w-4 shrink-0"
            style={{ color: 'var(--accent)' }}
            strokeWidth={2}
          />
          <span className="leading-relaxed">
            持久化登录态共享：B站 / 粉笔 / 中国大学 MOOC 扫码登录一次永久记住，切集自动重注入净化样式。
          </span>
        </div>

        {/* ==================== 2. 双主操作按钮与运行态条 / 浏览器友好降级 ==================== */}
        {canPurifyWindow ? (
          <div className="flex flex-col gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={launchingMode !== null}
                onClick={() => void handleLaunchPurify(true, undefined, 'dual')}
                className="cabin-tool-btn cabin-tool-btn-primary px-4 py-2.5 text-[length:var(--font-size-sm)]"
              >
                <Columns2 className="h-4 w-4 shrink-0" strokeWidth={2} />
                <span>
                  {launchingMode === 'dual'
                    ? '正在展开双屏…'
                    : '左净化窗 + 右贴边伴学'}
                </span>
              </button>

              <button
                type="button"
                disabled={launchingMode !== null}
                onClick={() => void handleLaunchPurify(false, undefined, 'single')}
                className="cabin-tool-btn px-4 py-2.5 text-[length:var(--font-size-sm)]"
              >
                <AppWindow className="h-4 w-4 shrink-0" strokeWidth={2} />
                <span>
                  {launchingMode === 'single'
                    ? '正在打开净化窗…'
                    : purifyState.open
                      ? '重新加载净化学习窗'
                      : '打开净化学习窗'}
                </span>
              </button>
            </div>

            {/* 净化窗运行中状态条 + 一键抓取当前集网址记入笔记 */}
            {purifyState.open && (
              <div
                className="cabin-reveal flex flex-col gap-2.5 p-3"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--status-on-soft)',
                  border: '1px solid var(--status-on-border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
                      <span
                        className="animate-breathe absolute inset-0 rounded-full"
                        style={{
                          backgroundColor: 'var(--status-on)',
                          opacity: 0.36,
                          transform: 'scale(1.65)',
                        }}
                      />
                      <span
                        className="relative h-2 w-2 rounded-full"
                        style={{ backgroundColor: 'var(--status-on)' }}
                      />
                    </span>
                    <span
                      className="shrink-0 text-[length:var(--font-size-xs)] font-semibold"
                      style={{ color: 'var(--status-on)' }}
                    >
                      净化学习窗运行中
                    </span>
                    <span
                      className="min-w-0 truncate font-mono text-[11px]"
                      style={{ color: 'var(--text-secondary)' }}
                      title={purifyState.url}
                    >
                      {purifyState.url}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={launchingMode !== null}
                      onClick={() =>
                        void handleLaunchPurify(false, purifyState.url || resource.source_path, 'reload')
                      }
                      className="cabin-tool-btn py-1"
                      title="将净化学习窗置前并重新同步当前净化规则"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${launchingMode === 'reload' ? 'animate-spin' : ''}`}
                        strokeWidth={2}
                      />
                      <span>置前 / 重载</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleClosePurify()}
                      className="cabin-tool-btn py-1"
                      style={{
                        borderColor: 'var(--status-bad-border)',
                        color: 'var(--status-bad)',
                      }}
                      title="关闭当前净化学习窗"
                    >
                      <XCircle className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>关闭净化窗</span>
                    </button>
                  </div>
                </div>

                {/* 一键抓取当前集网址记入笔记 */}
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={quickNoteText}
                    onChange={(e) => setQuickNoteText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCaptureUrlToNote();
                      }
                    }}
                    placeholder="可选：写一句当前集核心心得，留空将直接记入当前集网址…"
                    className="cabin-focus-ring min-w-[200px] flex-1 px-2.5 py-1.5 text-[length:var(--font-size-xs)]"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-elevated)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <button
                    type="button"
                    disabled={capturingNote}
                    onClick={() => void handleCaptureUrlToNote()}
                    className="cabin-tool-btn cabin-tool-btn-primary shrink-0 py-1.5"
                    title="实时读取净化学习窗跳转后的最新分集网址并一键存入右侧笔记栏"
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{capturingNote ? '抓取保存中…' : '抓取当前集网址记入笔记'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* 普通浏览器环境温和降级 */
          <div
            className="flex flex-col gap-2.5 p-3"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
            }}
          >
            <div className="flex items-start gap-2 text-[length:var(--font-size-xs)]">
              <Info
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2}
              />
              <span className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                当前运行在普通浏览器环境中，WebView2 净化学习窗与系统级贴边双屏需通过桌面客户端启动；您仍可在新标签页打开原网页，并在下方编辑保存净化规则。
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {safeHref && (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="cabin-tool-btn cabin-tool-btn-primary no-underline"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>在新标签页打开原网页</span>
                </a>
              )}
              <button
                type="button"
                disabled={capturingNote}
                onClick={() => void handleCaptureUrlToNote()}
                className="cabin-tool-btn"
              >
                <BookmarkPlus className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{capturingNote ? '保存中…' : '记录当前网址为笔记'}</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* ==================== 3. 实时净化规则控制台（「学习版 Via」） ==================== */}
      <section className="cabin-web-card flex flex-col gap-3.5" aria-label="实时网页净化规则控制台">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <Sparkles
                className="h-4 w-4 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={2}
              />
              <h3
                className="m-0 text-[length:var(--font-size-base)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                实时网页净化控制台
              </h3>
            </div>
            <p className="m-0 text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-muted)' }}>
              修改或开关净化规则时通过唯一样式节点无刷新热更新，绝不打断正在播放的课程视频。
            </p>
          </div>

          {/* 开启 / 暂停网页净化总开关 */}
          <button
            type="button"
            role="switch"
            aria-checked={purifyEnabled}
            onClick={() => void handleTogglePurifySwitch()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-2.5 py-1.5 transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-pill)',
              border: `1px solid ${purifyEnabled ? 'var(--accent-border)' : 'var(--border-default)'}`,
              backgroundColor: purifyEnabled ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
            }}
          >
            <span
              className={`cabin-purify-switch ${
                purifyEnabled ? 'cabin-purify-switch--on' : ''
              }`}
              aria-hidden="true"
            >
              <span className="cabin-purify-switch-thumb" />
            </span>
            <span
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: purifyEnabled ? 'var(--accent)' : 'var(--text-secondary)' }}
            >
              {purifyEnabled ? '已开启网页净化' : '已暂停网页净化'}
            </span>
          </button>
        </div>

        {/* 5 套内置净化预设一键切换胶囊 */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span
              className="text-[length:var(--font-size-xs)] font-semibold"
              style={{ color: 'var(--text-secondary)' }}
            >
              内置精选净化预设（一键切换并实时生效）
            </span>
            {loadingPresets && (
              <span
                className="inline-flex items-center gap-1 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <RefreshCw className="h-3 w-3 animate-spin" />
                <span>加载预设…</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {presets.map((preset) => {
              const isActive = activePresetDomain === preset.domain;
              const shortLabel = PRESET_SHORT_LABELS[preset.domain] ?? preset.name;
              return (
                <button
                  key={preset.domain}
                  type="button"
                  onClick={() => void handleSelectPresetPill(preset)}
                  title={preset.description}
                  className={`cabin-purify-pill ${isActive ? 'cabin-purify-pill--active' : ''}`}
                >
                  <span>{shortLabel}</span>
                  {preset.has_custom_override && (
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{
                        backgroundColor: isActive ? 'var(--text-on-accent)' : 'var(--accent)',
                      }}
                      title="包含域名自定义覆盖规则"
                    />
                  )}
                </button>
              );
            })}
          </div>

          {activePresetInfo && (
            <p
              className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              {activePresetInfo.name}：{activePresetInfo.description}
            </p>
          )}
        </div>

        {/* 可折叠自定义 CSS 规则编辑器 */}
        <div
          className="overflow-hidden"
          style={{
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface-subtle)',
          }}
        >
          <button
            type="button"
            onClick={() => setEditorExpanded((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <div className="flex items-center gap-2">
              <Code2 className="h-4 w-4" style={{ color: 'var(--accent)' }} strokeWidth={2} />
              <span
                className="text-[length:var(--font-size-xs)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                自定义 CSS 净化规则编辑器
              </span>
              {hasUnsavedCss && (
                <span
                  className="shrink-0 whitespace-nowrap px-1.5 py-0.2 text-[10.5px] font-medium"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--status-off-soft)',
                    border: '1px solid var(--status-off-border)',
                    color: 'var(--status-off)',
                  }}
                >
                  有未保存修改
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {draftCss.length} / {PURIFY_DOMAIN_CSS_MAX}
              </span>
              {editorExpanded ? (
                <ChevronUp className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
              ) : (
                <ChevronDown className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
              )}
            </div>
          </button>

          {editorExpanded && (
            <div
              className="flex flex-col gap-3 p-3"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              <textarea
                data-selectable="true"
                rows={8}
                maxLength={PURIFY_DOMAIN_CSS_MAX}
                value={draftCss}
                onChange={(e) => setDraftCss(e.target.value)}
                placeholder="输入标准 CSS 选择器隐藏推荐流、评论区或营销弹窗，例如：\n#comment, .recommend-list { display: none !important; }"
                className="cabin-focus-ring cabin-purify-editor w-full resize-y px-3 py-2.5 font-mono text-[length:var(--font-size-xs)] leading-relaxed"
              />

              <div className="flex flex-wrap items-center justify-between gap-2.5">
                {normalizedDomain ? (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[length:var(--font-size-xs)]">
                    <input
                      type="checkbox"
                      checked={saveAsDomainDefault}
                      onChange={(e) => setSaveAsDomainDefault(e.target.checked)}
                      className="h-3.5 w-3.5 cursor-pointer"
                      style={{ accentColor: 'var(--accent)' }}
                    />
                    <span style={{ color: 'var(--text-secondary)' }}>
                      同时设为{' '}
                      <code
                        className="px-1 py-0.2 font-mono text-[11px]"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface-elevated)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {normalizedDomain}
                      </code>{' '}
                      全局默认
                    </span>
                  </label>
                ) : (
                  <span />
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={resettingRule || savingRule}
                    onClick={() => void handleRestoreBuiltinDefault()}
                    className="cabin-tool-btn"
                    title="清除该域名自定义覆盖并恢复内置默认净化规则"
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{resettingRule ? '恢复中…' : '恢复内置默认'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={savingRule || resettingRule}
                    onClick={() => void handleSaveCustomCss()}
                    className="cabin-tool-btn cabin-tool-btn-primary"
                  >
                    <Zap className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{savingRule ? '保存并热更新中…' : '保存并实时热更新'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
