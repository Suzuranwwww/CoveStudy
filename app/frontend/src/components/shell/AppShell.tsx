/**
 * 商业级桌面应用主壳（AppShell）。
 *
 * 组合可折叠左侧边栏（Sidebar）、毛玻璃顶栏（TopBar）、独立滚动的主内容区、
 * 无边框桌面壳隐形八向缩放热区（FramelessResizeHandles），
 * 以及全局偏好设置弹窗（SettingsModal）与轻提示气泡（Toast）。
 * 预留 `onStartFocus` 回调供 `T1.4` 专注计时台直接挂载。
 */

import type { ReactNode } from 'react';
import { FramelessResizeHandles } from '@/components/shell/FramelessResizeHandles';
import { Sidebar } from '@/components/shell/Sidebar';
import { TopBar } from '@/components/shell/TopBar';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { Toast } from '@/components/ui/Toast';

export interface AppShellProps {
  children: ReactNode;
  /** 点击顶栏「开始专注 / 专注进行中」胶囊时的外部回调（预留给 T1.4）。 */
  onStartFocus?: () => void;
  /** 点击顶栏「贴边伴学」按钮时的回调（进入 380px 贴边伴学条或浏览器窄屏预览）。 */
  onEnterDock?: () => void;
}

export function AppShell({ children, onStartFocus, onEnterDock }: AppShellProps) {
  return (
    <div
      className="app-shell-root flex h-full w-full overflow-hidden"
      style={{
        color: 'var(--text-primary)',
      }}
    >
      <FramelessResizeHandles />

      <Sidebar />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBar onStartFocus={onStartFocus} onEnterDock={onEnterDock} />

        <main
          className="flex-1 overflow-y-auto"
          style={{
            padding: 'var(--space-page)',
          }}
        >
          {children}
        </main>
      </div>

      <SettingsModal />
      <Toast />
    </div>
  );
}
