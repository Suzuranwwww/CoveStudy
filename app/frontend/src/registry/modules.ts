/**
 * 模块化导航注册表（Modular Registry）。
 *
 * - 为 Phase 2 / Phase 3 及未来开源 MOD 生态提供统一的数据驱动注册机制；
 * - 严守宪章第 1 条反臃肿纪律：侧边栏核心入口严格控制在 4 个以内，
 *   完整构建「首页 / 目标与计划 / AI 伴学 / 学习舱」四大核心常驻闭环。
 */

import { Home, MonitorPlay, Sparkles, Target, type LucideIcon } from 'lucide-react';

/** 导航模块唯一标识（开放字符串联合类型，方便后续插件扩展）。 */
export type ModuleId = 'home' | 'goals' | 'copilot' | 'cabin' | (string & {});

/** 单个可注册模块的标准元数据描述。 */
export interface AppModule {
  /** 模块唯一 ID */
  id: ModuleId;
  /** 侧边栏与顶栏展示名称 */
  label: string;
  /** 简短中文职责说明 */
  description: string;
  /** Lucide 线性图标组件 */
  icon: LucideIcon;
  /** 是否在当前版本启用 */
  enabled: boolean;
  /** 排序权重（数值越小越靠前） */
  order: number;
  /** 所属分区：核心内置模块或未来 MOD 扩展模块 */
  section: 'core' | 'extension';
  /** 可选阶段标注或角标 */
  badge?: string;
}

/** 内部模块注册表存储（按 ID 维护，避免重复注册）。 */
const moduleStore = new Map<ModuleId, AppModule>([
  [
    'home',
    {
      id: 'home',
      label: '首页',
      description: '沉浸专注大厅与学习日历',
      icon: Home,
      enabled: true,
      order: 10,
      section: 'core',
    },
  ],
  [
    'goals',
    {
      id: 'goals',
      label: '目标与计划',
      description: '多学习目标、AI 30 秒拆解与极简行动清单',
      icon: Target,
      enabled: true,
      order: 20,
      section: 'core',
    },
  ],
  [
    'copilot',
    {
      id: 'copilot',
      label: 'AI 伴学',
      description: '目标上下文答疑、认知档案与学习周复盘',
      icon: Sparkles,
      enabled: true,
      order: 30,
      section: 'core',
    },
  ],
  [
    'cabin',
    {
      id: 'cabin',
      label: '学习舱',
      description: '本地视频与 PDF 沉浸研学、锚点笔记与低 Token 视觉助教',
      icon: MonitorPlay,
      enabled: true,
      order: 40,
      section: 'core',
    },
  ],
]);

/** 获取当前所有已启用的模块列表（按 order 升序排列）。 */
export function getActiveModules(): AppModule[] {
  return Array.from(moduleStore.values())
    .filter((mod) => mod.enabled)
    .sort((a, b) => a.order - b.order);
}

/** 根据 ID 查找模块定义。 */
export function getModuleById(id: ModuleId): AppModule | undefined {
  return moduleStore.get(id);
}

/**
 * 动态注册新模块（供 Phase 2/3 功能或未来社区 MOD 调用）。
 * 若同 ID 模块已存在则进行安全更新。
 */
export function registerModule(mod: AppModule): void {
  moduleStore.set(mod.id, mod);
}
