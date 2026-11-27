/**
 * 极简毛玻璃顶栏组件（TopBar）。
 *
 * - 左侧展示当前导航模块名称与当日中文日期；
 * - 无边框桌面壳模式下支持顶栏空白区平滑拖拽与双击切换工作区最大化，并在最右侧「开始专注」胶囊后
 *   以极细竖线隔开渲染 `<WindowControls />`（普通浏览器与 Edge `--app` 降级窗绝不渲染双按钮）；
 * - 右侧常驻精致「开始专注」胶囊按钮；当检测到后端存在未结束的 `active_session` 时，
 *   自动切换为带柔和呼吸灯的「专注进行中」状态胶囊，点击触发 `onStartFocus` 回调。
 */

import { HelpCircle, PanelRight, Play, RefreshCw, Timer, WifiOff } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { WindowControls } from '@/components/shell/WindowControls';
import { useTour } from '@/components/tour/TourContext';
import { getTourScene, resolveSceneIdFromModule } from '@/components/tour/tourRegistry';
import { getModuleById } from '@/registry/modules';
import {
  createDragRegionHandlers,
  useDesktopWindow,
} from '@/utils/desktopBridge';

interface TopBarProps {
  /** 点击「开始专注 / 专注进行中」胶囊时的回调（供 T1.4 专注计时台无缝接入）。 */
  onStartFocus?: () => void;
  /** 点击「贴边伴学」按钮时的回调（桌面壳触发 380px 贴边，普通浏览器切换窄屏预览）。 */
  onEnterDock?: () => void;
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function formatTodayChinese(): string {
  const now = new Date();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const weekday = WEEKDAY_LABELS[now.getDay()];
  return `${month}月${day}日 · ${weekday}`;
}

export function TopBar({ onStartFocus, onEnterDock }: TopBarProps) {
  const {
    activeModuleId,
    backendOnline,
    homeSummary,
    enabledPlugins,
    refreshAll,
    showToast,
  } = useApp();

  const { startTour } = useTour();
  const currentTourScene = resolveSceneIdFromModule(activeModuleId, false);
  const currentTourMeta = getTourScene(currentTourScene);
  const currentModule = getModuleById(activeModuleId);
  const activePlugin = activeModuleId.startsWith('mod:')
    ? enabledPlugins.find((item) => `mod:${item.id}` === activeModuleId) ?? null
    : null;
  const headerTitle = activePlugin?.name ?? currentModule?.label ?? '首页';
  const activeSession = homeSummary?.active_session ?? null;
  const { isFramelessDesktop, canDock, startDrag, toggleMaximize } = useDesktopWindow();
  const dragHandlers = createDragRegionHandlers({
    enabled: isFramelessDesktop,
    startDrag,
    toggleMaximize,
  });

  const handleFocusClick = () => {
    if (onStartFocus) {
      onStartFocus();
      return;
    }
    if (activeSession) {
      showToast(
        `检测到进行中的专注会话（目标 ${activeSession.planned_mins} 分钟），专注计时台将在 T1.4 接入后一键恢复`,
        'info',
      );
      return;
    }
    showToast('专注计时台将在 T1.4 接入，届时可一键开启沉浸专注', 'info');
  };

  return (
    <header
      className={`surface-glass sticky top-0 z-20 flex shrink-0 items-center justify-between ${
        isFramelessDesktop ? 'pywebview-drag-region' : ''
      }`}
      {...dragHandlers}
      style={{
        height: 'var(--topbar-height)',
        paddingLeft: 'var(--space-page)',
        paddingRight: isFramelessDesktop ? '14px' : 'var(--space-page)',
        backgroundColor: 'var(--bg-topbar)',
        borderBottom: '1px solid var(--border-subtle)',
      }}
    >
      {/* 左侧：当前视图标题与当日日期 */}
      <div className="flex min-w-0 items-baseline gap-3">
        <h1
          className="m-0 truncate font-semibold tracking-tight"
          style={{
            fontSize: 'var(--font-size-title)',
            color: 'var(--text-primary)',
          }}
        >
          {headerTitle}
        </h1>
        <span
          className="hidden shrink-0 whitespace-nowrap text-[length:var(--font-size-sm)] sm:inline"
          style={{ color: 'var(--text-muted)' }}
        >
          {formatTodayChinese()}
        </span>
      </div>

      {/* 右侧：离线重试提示（仅离线时显示） + 常驻「开始专注」胶囊 + 无边框桌面窗口控制组 */}
      <div className="flex shrink-0 items-center gap-2.5">
        {!backendOnline && (
          <button
            type="button"
            data-no-drag="true"
            onClick={() => {
              void refreshAll();
              showToast('正在尝试重新连接本地学习服务…', 'info');
            }}
            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-opacity hover:opacity-85"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--status-off-soft)',
              border: '1px solid var(--status-off-border)',
              color: 'var(--status-off)',
            }}
            title="点击重试连接本地后端"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
            <span>离线模式</span>
            <RefreshCw className="h-3 w-3 shrink-0 opacity-80" strokeWidth={2} />
          </button>
        )}

        <button
          type="button"
          data-no-drag="true"
          onClick={() => startTour(currentTourScene)}
          title={`查看${currentTourMeta.label}引导`}
          aria-label={`查看${currentTourMeta.label}引导`}
          className="flex shrink-0 cursor-pointer items-center justify-center transition-all duration-150 hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
          style={{
            width: 'calc(var(--control-height) - 4px)',
            height: 'calc(var(--control-height) - 4px)',
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-muted)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          <HelpCircle className="h-4 w-4 shrink-0" strokeWidth={1.9} />
        </button>

        <div data-tour="topbar-actions" className="flex shrink-0 items-center gap-2.5">
          {onEnterDock && (
            <button
              type="button"
              data-no-drag="true"
              onClick={onEnterDock}
              title={
                canDock
                  ? '切换为 380px 置顶贴边伴学条（适配外部网课与净化学习窗）'
                  : '切换 380px 贴边伴学条窄屏预览模式'
              }
              aria-label="切换贴边伴学模式"
              className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 font-medium transition-all duration-150 hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
              style={{
                height: 'calc(var(--control-height) - 2px)',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-secondary)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <PanelRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="hidden text-[length:var(--font-size-xs)] md:inline">贴边伴学</span>
            </button>
          )}

          {activeSession ? (
            <button
              type="button"
              data-no-drag="true"
              onClick={handleFocusClick}
              className="group flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-4 font-medium transition-all duration-150"
              style={{
                height: 'calc(var(--control-height) - 2px)',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--status-on-soft)',
                border: '1px solid var(--status-on-border)',
                color: 'var(--status-on)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
                <span
                  className="animate-breathe absolute inset-0 rounded-full"
                  style={{
                    backgroundColor: 'var(--status-on)',
                    opacity: 0.38,
                    transform: 'scale(1.6)',
                  }}
                />
                <span
                  className="relative h-2 w-2 rounded-full"
                  style={{ backgroundColor: 'var(--status-on)' }}
                />
              </span>
              <Timer className="h-4 w-4 shrink-0" strokeWidth={2} />
              <span className="text-[length:var(--font-size-sm)]">专注进行中</span>
              <span
                className="hidden shrink-0 rounded-full px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[11px] sm:inline"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-secondary)',
                }}
              >
                {activeSession.planned_mins}m
              </span>
            </button>
          ) : (
            <button
              type="button"
              data-no-drag="true"
              onClick={handleFocusClick}
              className="group flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-4 font-medium transition-all duration-150 hover:brightness-105 active:scale-[0.985]"
              style={{
                height: 'calc(var(--control-height) - 2px)',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              <Play
                className="h-3.5 w-3.5 shrink-0 fill-current transition-transform duration-150 group-hover:translate-x-[1px]"
                strokeWidth={2}
              />
              <span className="text-[length:var(--font-size-sm)]">开始专注</span>
            </button>
          )}
        </div>

        {isFramelessDesktop && (
          <>
            <span
              aria-hidden="true"
              className="mx-0.5 h-4 w-px shrink-0"
              style={{ backgroundColor: 'var(--border-default)' }}
            />
            <WindowControls />
          </>
        )}
      </div>
    </header>
  );
}
