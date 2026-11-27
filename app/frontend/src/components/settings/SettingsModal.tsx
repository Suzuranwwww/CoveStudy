/**
 * 桌面级双栏设置弹窗（SettingsModal）。
 *
 * - 左侧固定导航栏切换四大设置域：外观与皮肤 / 大模型连接 / 专注习惯 / 数据备份；
 * - 四个页签均已接入真实业务组件并支持持久化落库与全局上下文即时联动；
 * - 支持 Esc 键与遮罩层点击关闭，全部视觉元素严格由 CSS 变量设计令牌驱动。
 */

import { useEffect } from 'react';
import {
  CheckCircle2,
  Cpu,
  Database,
  Loader2,
  Palette,
  Puzzle,
  ShieldCheck,
  Timer,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useApp, type SettingsTabId } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import { AppearanceSettingsTab } from '@/components/settings/AppearanceSettingsTab';
import { DataSettingsTab } from '@/components/settings/DataSettingsTab';
import { FocusSettingsTab } from '@/components/settings/FocusSettingsTab';
import { LlmSettingsTab } from '@/components/settings/LlmSettingsTab';
import { PluginsSettingsTab } from '@/components/settings/PluginsSettingsTab';

interface SettingsNavItem {
  id: SettingsTabId;
  label: string;
  description: string;
  icon: LucideIcon;
  ready: boolean;
}

const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
  {
    id: 'appearance',
    label: '外观与皮肤',
    description: '预设主题、字号、全局壁纸与大厅插画',
    icon: Palette,
    ready: true,
  },
  {
    id: 'llm',
    label: '大模型连接',
    description: '多厂商模型配置、一键预设与连通测速',
    icon: Cpu,
    ready: true,
  },
  {
    id: 'focus',
    label: '专注习惯',
    description: '每日专注目标与专注台默认推荐时长',
    icon: Timer,
    ready: true,
  },
  {
    id: 'data',
    label: '数据备份',
    description: '本地 SQLite 数据概览与一键 JSON 导出',
    icon: Database,
    ready: true,
  },
  {
    id: 'plugins',
    label: '扩展 MOD',
    description: '沙箱插件管理、官方示例与 .zip 社区包导入',
    icon: Puzzle,
    ready: true,
  },
];

export function SettingsModal() {
  const {
    settingsOpen,
    settingsTab,
    setSettingsTab,
    closeSettings,
    brand,
  } = useApp();
  const { settingsSaving, fontScale } = useTheme();
  const isLargeFont = fontScale === 'large';

  // 支持按 Esc 快捷关闭弹窗
  useEffect(() => {
    if (!settingsOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeSettings();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [settingsOpen, closeSettings]);

  if (!settingsOpen) return null;

  const activeNav =
    SETTINGS_NAV_ITEMS.find((item) => item.id === settingsTab) ?? SETTINGS_NAV_ITEMS[0];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
      style={{
        backgroundColor: 'var(--bg-overlay)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          closeSettings();
        }
      }}
    >
      <div
        className={`animate-modal-enter flex h-[min(680px,88vh)] overflow-hidden ${
          isLargeFont ? 'w-[min(960px,100%)]' : 'w-[min(900px,100%)]'
        }`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        {/* 左侧设置页签导航 */}
        <aside
          className={`flex shrink-0 flex-col justify-between p-3.5 ${
            isLargeFont ? 'w-52 sm:w-56' : 'w-48 sm:w-52'
          }`}
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            borderRight: '1px solid var(--border-subtle)',
          }}
        >
          <div>
            <div className="px-2.5 pt-1 pb-3">
              <h2
                id="settings-modal-title"
                className="m-0 text-[15px] font-semibold text-[var(--text-primary)]"
              >
                偏好设置
              </h2>
              <p className="mt-0.5 mb-0 truncate text-[length:var(--font-size-xs)] text-[var(--text-muted)]">
                {brand.display_name}
              </p>
            </div>

            <nav className="flex flex-col gap-1" aria-label="设置分类">
              {SETTINGS_NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = settingsTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSettingsTab(item.id)}
                    className="flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left transition-colors duration-150"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                      color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
                      fontWeight: isActive ? 600 : 500,
                    }}
                  >
                    <Icon className="h-4 w-4 shrink-0" strokeWidth={isActive ? 2.1 : 1.85} />
                    <span className="truncate whitespace-nowrap text-[length:var(--font-size-sm)]">
                      {item.label}
                    </span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div
            className="flex items-center gap-2 px-2.5 py-2 text-[length:var(--font-size-xs)] text-[var(--text-muted)]"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
            <span className="truncate">数据全部存储于本机</span>
          </div>
        </aside>

        {/* 右侧设置内容主面板 */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* 顶部栏：当前页签标题 + 保存状态 + 关闭按钮 */}
          <div
            className="flex shrink-0 items-center justify-between px-6 py-4"
            style={{ borderBottom: '1px solid var(--border-subtle)' }}
          >
            <div className="min-w-0">
              <div className="text-[15.5px] font-semibold text-[var(--text-primary)]">
                {activeNav.label}
              </div>
              <div className="mt-0.5 text-[length:var(--font-size-xs)] text-[var(--text-muted)]">
                {activeNav.description}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              {settingsSaving ? (
                <span
                  className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={2} />
                  <span>正在保存…</span>
                </span>
              ) : (
                <span
                  className="hidden shrink-0 items-center gap-1 whitespace-nowrap text-[length:var(--font-size-xs)] sm:flex"
                  style={{ color: 'var(--status-on)' }}
                >
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>本地已同步</span>
                </span>
              )}

              <button
                type="button"
                onClick={closeSettings}
                aria-label="关闭偏好设置"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <X className="h-4 w-4" strokeWidth={2} />
              </button>
            </div>
          </div>

          {/* 滚动内容区域 */}
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {settingsTab === 'appearance' && <AppearanceSettingsTab />}
            {settingsTab === 'llm' && <LlmSettingsTab />}
            {settingsTab === 'focus' && <FocusSettingsTab />}
            {settingsTab === 'data' && <DataSettingsTab />}
            {settingsTab === 'plugins' && <PluginsSettingsTab />}
          </div>
        </div>
      </div>
    </div>
  );
}
