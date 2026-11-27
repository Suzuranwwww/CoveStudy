/**
 * MOD 扩展图标白名单安全映射表（pluginIcons）。
 *
 * 将后端 `manifest.json` 校验通过的图标名白名单安全映射为 `lucide-react` 线性图标组件，
 * 任何未知或空值统一回落到 `Puzzle`，确保永不渲染异常或越权引入外部图标。
 */

import {
  BookOpen,
  Brain,
  Compass,
  FlaskConical,
  Layers,
  Puzzle,
  Sparkles,
  SquareStack,
  Timer,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

export const PLUGIN_ICON_MAP: Record<string, LucideIcon> = {
  puzzle: Puzzle,
  layers: Layers,
  'book-open': BookOpen,
  brain: Brain,
  sparkles: Sparkles,
  timer: Timer,
  cards: SquareStack,
  compass: Compass,
  wrench: Wrench,
  flask: FlaskConical,
};

/** 根据清单 `icon` 字段获取对应的 Lucide 图标组件，未知值安全回落 `Puzzle`。 */
export function getPluginIcon(iconName?: string | null): LucideIcon {
  if (!iconName) return Puzzle;
  const normalized = iconName.trim().toLowerCase();
  return PLUGIN_ICON_MAP[normalized] ?? Puzzle;
}

/** SDK v1.1 权限中文标签与说明（供设置页与宿主顶栏统一展示）。 */
export interface PluginPermissionMeta {
  label: string;
  description: string;
}

export const PLUGIN_PERMISSION_META: Record<string, PluginPermissionMeta> = {
  theme: {
    label: '主题适配',
    description: '接收宿主设计令牌 CSS 变量，自动同步浅色、暗色与强调色皮肤',
  },
  storage: {
    label: '独立存储',
    description: '读写仅属于本 MOD 的隔离数据空间（上限 2 MB）',
  },
  'read:goals': {
    label: '只读目标',
    description: '只读获取你的学习目标列表与进度摘要',
  },
  'read:reflections': {
    label: '只读认知卡',
    description: '只读获取你的收工小结与费曼认知卡',
  },
  'read:notes': {
    label: '只读学习笔记',
    description: '只读获取学习舱资料摘要与锚点笔记（已自动脱敏，不含本机路径）',
  },
  'write:toast': {
    label: '顶部轻提示',
    description: '在应用顶部显示不超过 120 字的简短反馈提示',
  },
  'clipboard:write': {
    label: '剪贴板写入',
    description: '允许通过宿主把提示词或卡组数据复制到系统剪贴板',
  },
  'ai:flashcards': {
    label: 'AI 智能拆卡',
    description: '请求宿主拆解长文本为短闪卡（每次均须经你点击确认后才消耗 API Token）',
  },
};

/** 获取权限标识的中文展示名称（未知标识回落原标识）。 */
export function getPermissionMeta(permission: string): PluginPermissionMeta {
  return (
    PLUGIN_PERMISSION_META[permission] ?? {
      label: permission,
      description: '扩展声明的权限标识',
    }
  );
}
