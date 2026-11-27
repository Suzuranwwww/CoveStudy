/**
 * 商业级可折叠左侧导航栏（Sidebar）。
 *
 * - 展开态：展示动态品牌标识、数据驱动导航列表、底部 API 四态健康胶囊、左下设置入口与动态版本号；
 * - 折叠态：平滑收拢为精致窄轨，保持图标与左下角设置按钮垂直对齐，过渡自然无文字闪烁；
 * - 严格遵守 N-04 品牌真源：品牌名与版本号全部动态读取自 `GET /api/brand`。
 */

import { PanelLeftClose, PanelLeftOpen, Settings } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { getActiveModules } from '@/registry/modules';
import { getPluginIcon } from '@/components/plugins/pluginIcons';
import { LlmHealthPill } from '@/components/shell/LlmHealthPill';
import {
  createDragRegionHandlers,
  useDesktopWindow,
} from '@/utils/desktopBridge';

/** 极简几何品牌徽章（纯内联 SVG，颜色完全跟随主题强调色令牌）。 */
function BrandMark() {
  return (
    <span
      className="flex h-8 w-8 shrink-0 items-center justify-center"
      style={{
        borderRadius: 'var(--radius-sm)',
        backgroundColor: 'var(--accent-soft)',
        border: '1px solid var(--accent-border)',
        color: 'var(--accent)',
      }}
      aria-hidden="true"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
        <path
          d="M4.5 6.75C4.5 5.507 5.507 4.5 6.75 4.5H10.5C11.328 4.5 12 5.172 12 6V18.75C12 18.06 11.44 17.5 10.75 17.5H6.75C5.507 17.5 4.5 16.493 4.5 15.25V6.75Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M19.5 6.75C19.5 5.507 18.493 4.5 17.25 4.5H13.5C12.672 4.5 12 5.172 12 6V18.75C12 18.06 12.56 17.5 13.25 17.5H17.25C18.493 17.5 19.5 16.493 19.5 15.25V6.75Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <circle cx="15.75" cy="10.25" r="1.25" fill="currentColor" />
      </svg>
    </span>
  );
}

export function Sidebar() {
  const {
    brand,
    backendOnline,
    llmHealth,
    enabledPlugins,
    activeModuleId,
    setActiveModuleId,
    sidebarCollapsed,
    toggleSidebar,
    openSettings,
  } = useApp();

  const modules = getActiveModules();
  const { isFramelessDesktop, startDrag, toggleMaximize } = useDesktopWindow();
  const dragHandlers = createDragRegionHandlers({
    enabled: isFramelessDesktop,
    startDrag,
    toggleMaximize,
  });

  return (
    <aside
      aria-label="主导航栏"
      className="app-sidebar-surface relative z-30 flex h-full shrink-0 flex-col select-none"
      style={{
        width: sidebarCollapsed
          ? 'var(--sidebar-collapsed-width)'
          : 'var(--sidebar-width)',
        backgroundColor: 'var(--bg-sidebar)',
        borderRight: '1px solid var(--border-subtle)',
        transition: 'width var(--duration-normal) var(--ease-out)',
      }}
    >
      {/* 顶部品牌区与折叠按钮（无边框模式下空白区支持平滑拖拽与双击最大化） */}
      <div
        className={`flex shrink-0 items-center ${
          isFramelessDesktop ? 'pywebview-drag-region' : ''
        }`}
        {...dragHandlers}
        style={{
          height: 'var(--topbar-height)',
          paddingLeft: sidebarCollapsed ? '0px' : '14px',
          paddingRight: sidebarCollapsed ? '0px' : '12px',
          justifyContent: sidebarCollapsed ? 'center' : 'space-between',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        {sidebarCollapsed ? (
          <button
            type="button"
            data-no-drag="true"
            onClick={toggleSidebar}
            title={`展开侧边栏（${brand.display_name}）`}
            aria-label="展开侧边栏"
            className="group relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="transition-opacity duration-150 group-hover:opacity-0">
              <BrandMark />
            </span>
            <PanelLeftOpen
              className="absolute h-[18px] w-[18px] opacity-0 transition-opacity duration-150 group-hover:opacity-100"
              style={{ color: 'var(--text-primary)' }}
              strokeWidth={1.85}
            />
          </button>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
              <BrandMark />
              <div className="min-w-0">
                <div
                  className="truncate text-[14.5px] font-semibold tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                  title={brand.display_name}
                >
                  {brand.display_name}
                </div>
              </div>
            </div>

            <button
              type="button"
              data-no-drag="true"
              onClick={toggleSidebar}
              title="收起侧边栏"
              aria-label="收起侧边栏"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <PanelLeftClose className="h-[17px] w-[17px]" strokeWidth={1.85} />
            </button>
          </>
        )}
      </div>

      {/* 中部模块导航列表（数据驱动，Phase 1 保持极简单主入口） */}
      <nav
        className="flex-1 overflow-y-auto py-3"
        style={{
          paddingLeft: sidebarCollapsed ? '10px' : '12px',
          paddingRight: sidebarCollapsed ? '10px' : '12px',
        }}
      >
        <ul data-tour="sidebar-nav" className="m-0 flex list-none flex-col gap-1 p-0">
          {modules.map((mod) => {
            const Icon = mod.icon;
            const isActive = activeModuleId === mod.id;

            return (
              <li key={mod.id}>
                <button
                  type="button"
                  onClick={() => setActiveModuleId(mod.id)}
                  title={sidebarCollapsed ? mod.label : undefined}
                  aria-current={isActive ? 'page' : undefined}
                  className="group relative flex w-full cursor-pointer items-center overflow-hidden transition-colors duration-150"
                  style={{
                    height: 'var(--control-height)',
                    borderRadius: 'var(--radius-md)',
                    paddingLeft: sidebarCollapsed ? '0px' : '11px',
                    paddingRight: sidebarCollapsed ? '0px' : '11px',
                    justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
                    gap: sidebarCollapsed ? '0px' : '10px',
                    backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                    color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
                    fontWeight: isActive ? 600 : 500,
                  }}
                >
                  {/* 左侧克制激活指示条 */}
                  {isActive && !sidebarCollapsed && (
                    <span
                      aria-hidden="true"
                      className="absolute top-2 bottom-2 left-0 w-[3px] rounded-r-full"
                      style={{ backgroundColor: 'var(--accent)' }}
                    />
                  )}

                  <Icon
                    className="h-[18px] w-[18px] shrink-0 transition-transform duration-150 group-hover:scale-[1.03]"
                    strokeWidth={isActive ? 2.1 : 1.85}
                  />

                  {!sidebarCollapsed && (
                    <span className="truncate whitespace-nowrap text-[length:var(--font-size-base)]">
                      {mod.label}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>

        {/* 反臃肿红线：仅当存在已启用的合法 MOD 时才按需显隐扩展区，0 启用时与原侧栏 100% 一致 */}
        {enabledPlugins.length > 0 && (
          <div
            className="mt-3 pt-3"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            {!sidebarCollapsed && (
              <div
                className="mb-1.5 px-2.5 text-[11px] font-medium tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                扩展
              </div>
            )}
            <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="扩展 MOD">
              {enabledPlugins.map((plugin) => {
                const modId = `mod:${plugin.id}`;
                const isActive = activeModuleId === modId;
                const PluginIcon = getPluginIcon(plugin.icon);

                return (
                  <li key={plugin.id}>
                    <button
                      type="button"
                      onClick={() => setActiveModuleId(modId)}
                      title={sidebarCollapsed ? plugin.name : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      className="group relative flex w-full cursor-pointer items-center overflow-hidden transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                      style={{
                        height: 'var(--control-height)',
                        borderRadius: 'var(--radius-md)',
                        paddingLeft: sidebarCollapsed ? '0px' : '11px',
                        paddingRight: sidebarCollapsed ? '0px' : '11px',
                        justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
                        gap: sidebarCollapsed ? '0px' : '10px',
                        backgroundColor: isActive ? 'var(--bg-active)' : 'transparent',
                        color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
                        fontWeight: isActive ? 600 : 500,
                      }}
                    >
                      {isActive && !sidebarCollapsed && (
                        <span
                          aria-hidden="true"
                          className="absolute top-2 bottom-2 left-0 w-[3px] rounded-r-full"
                          style={{ backgroundColor: 'var(--accent)' }}
                        />
                      )}

                      <PluginIcon
                        className="h-[18px] w-[18px] shrink-0 transition-transform duration-150 group-hover:scale-[1.03]"
                        strokeWidth={isActive ? 2.1 : 1.85}
                      />

                      {!sidebarCollapsed && (
                        <span className="truncate whitespace-nowrap text-[length:var(--font-size-base)]">
                          {plugin.name}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </nav>

      {/* 底部状态与常驻操作区：API 四态健康灯 + 左下角偏好设置 & 动态版本号 */}
      <div
        data-tour="sidebar-settings"
        className="flex shrink-0 flex-col gap-2 py-3"
        style={{
          paddingLeft: sidebarCollapsed ? '10px' : '12px',
          paddingRight: sidebarCollapsed ? '10px' : '12px',
          borderTop: '1px solid var(--border-subtle)',
        }}
      >
        <LlmHealthPill
          health={llmHealth}
          backendOnline={backendOnline}
          collapsed={sidebarCollapsed}
          onClick={() => openSettings('llm')}
        />

        <button
          type="button"
          onClick={() => openSettings('appearance')}
          title={
            sidebarCollapsed
              ? `偏好设置${brand.version ? ` · v${brand.version}` : ''}`
              : '打开偏好设置'
          }
          aria-label="打开偏好设置"
          className="flex w-full cursor-pointer items-center transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          style={{
            height: 'var(--control-height)',
            borderRadius: 'var(--radius-md)',
            paddingLeft: sidebarCollapsed ? '0px' : '11px',
            paddingRight: sidebarCollapsed ? '0px' : '10px',
            justifyContent: sidebarCollapsed ? 'center' : 'space-between',
            color: 'var(--text-secondary)',
          }}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <Settings className="h-[17px] w-[17px] shrink-0" strokeWidth={1.85} />
            {!sidebarCollapsed && (
              <span className="truncate whitespace-nowrap text-[length:var(--font-size-sm)] font-medium text-[var(--text-primary)]">
                偏好设置
              </span>
            )}
          </span>

          {!sidebarCollapsed && brand.version && (
            <span
              className="ml-2 shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                color: 'var(--text-muted)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              v{brand.version}
            </span>
          )}
        </button>
      </div>
    </aside>
  );
}
