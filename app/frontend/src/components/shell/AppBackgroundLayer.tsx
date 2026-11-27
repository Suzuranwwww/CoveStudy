/**
 * 软件全局背景壁纸底图层（AppBackgroundLayer）。
 *
 * 架构与护眼设计：
 * 1. 挂载于 `#root`（`isolation: isolate`）内最底层（`z-index: -1`），绝不抢夺任何交互事件或弹窗层级；
 * 2. 底层依托 `--bg-canvas`（晨光手账 / 极简白昼 / 静谧深空），通过 `--app-bg-opacity`（0.10~0.70）
 *    与 `--app-bg-blur`（0~16px）柔和融入主题色域，强白图在深色模式下也不会刺眼；
 * 3. 图片四周外扩 24px（配合 `overflow: hidden`），彻底杜绝高斯模糊产生白边或露边；
 * 4. 未开启或图片缺失时自动隐退并移除 `data-app-bg`，零 GPU 占用、零破图图标。
 */

import { useEffect, useState } from 'react';
import { useTheme } from '@/context/ThemeContext';

export function AppBackgroundLayer() {
  const { uiSettings } = useTheme();
  const [loadFailed, setLoadFailed] = useState<boolean>(false);

  const activeSrc =
    uiSettings.app_bg_mode === 'custom' ? uiSettings.app_bg_image.trim() : '';

  useEffect(() => {
    setLoadFailed(false);
  }, [activeSrc]);

  useEffect(() => {
    const root = document.documentElement;
    if (activeSrc && !loadFailed) {
      root.setAttribute('data-app-bg', 'active');
    } else {
      root.removeAttribute('data-app-bg');
    }
  }, [activeSrc, loadFailed]);

  if (!activeSrc || loadFailed) {
    return null;
  }

  return (
    <div
      aria-hidden="true"
      className="app-bg-layer pointer-events-none fixed inset-0 overflow-hidden select-none"
    >
      <img
        src={activeSrc}
        alt=""
        onError={() => setLoadFailed(true)}
        className="app-bg-layer__img"
      />
    </div>
  );
}
