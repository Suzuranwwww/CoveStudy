/**
 * 分场景聚光灯新手教程声明式注册表（tourRegistry.ts）。
 *
 * ============================================================================
 * 【面向未来的 2 步极简扩展指南】
 *
 * 1. 新增引导步骤（已有页面）：
 *    - 第一步：在目标业务组件的元素上贴一个极轻的锚点属性，例如 `data-tour="my-new-feature"`；
 *    - 第二步：在下方 `TOUR_SCENES` 对应场景的 `steps` 数组中追加 1 条步骤对象即可（零耦合、不破坏已有步骤）。
 *
 * 2. 新增整页场景：
 *    - 第一步：在 `TourSceneId` 联合类型中追加新场景 ID，并在 `resolveSceneIdFromModule()` 中补充映射；
 *    - 第二步：在 `TOUR_SCENES` 中新增该场景配置（设置 `autoOnFirstVisit` 控制是否首次自动轻提示），
 *      并在页面组件上贴好对应的 `data-tour` 锚点即可生效。
 *
 * 约定：
 * - 全部引导文案面向零基础学习者，使用亲切大白话，严禁出现代码或接口术语；
 * - 带 `demoKey` 的步骤仅用于纯内存演示预览，绝不触发真实 API 请求、不消耗 Token、不写数据库。
 * ============================================================================
 */

export type TourSceneId = 'home' | 'goals' | 'copilot' | 'cabin' | 'dock' | 'mod';

export type TourShape = 'rect' | 'pill' | 'circle';

export type TourPlacement = 'right' | 'left' | 'bottom' | 'top' | 'center';

export interface TourStep {
  /** 步骤唯一标识（仅用于内部 React key 与排查） */
  id: string;
  /** 目标元素选择器（统一使用 `[data-tour="<id>"]`） */
  targetSelector: string;
  /** 目标未渲染时的降级选择器（同样对应真实 `data-tour` 锚点） */
  fallbackSelector?: string;
  /** 可选附属高亮元素选择器（例如贴边演示实时字幕条，与主按钮共同清晰展示且避免被讲解卡片遮挡） */
  secondarySelector?: string;
  /** 聚光灯挖空形状：卡片圆角 / 胶囊圆角 / 正圆 */
  shape: TourShape;
  /** 讲解卡片首选避让方向（越界时自动按 right → left → bottom → top → center 智能切换） */
  placement: TourPlacement;
  /** 聚光灯外扩留白像素（默认 6） */
  padding?: number;
  /** 纯内存演示态键值（用于贴边伴学演示实时字幕或收工复盘弹窗） */
  demoKey?: string;
  /** 步骤大白话标题 */
  title: string;
  /** 步骤大白话说明正文 */
  body: string;
}

export interface TourSceneConfig {
  id: TourSceneId;
  /** 场景中文名称（用于顶栏 `?` 提示、进度胶囊与设置统计） */
  label: string;
  /** 首次进入该场景时是否自动触发 1 次轻引导（扩展 MOD 仅手动点 `?` 触发） */
  autoOnFirstVisit: boolean;
  steps: TourStep[];
}

/** 已看过场景的纯前端本地持久化键（桌面 WebView2 持久化目录重启不丢失） */
export const TOUR_STORAGE_KEY = 'ai_study_tour_seen_v1';

/** 支持首次进入自动触发的核心场景列表（共 5 个） */
export const AUTO_TOUR_SCENE_IDS: ReadonlyArray<TourSceneId> = [
  'home',
  'goals',
  'copilot',
  'cabin',
  'dock',
];

export const TOUR_SCENES: Record<TourSceneId, TourSceneConfig> = {
  home: {
    id: 'home',
    label: '首页大厅',
    autoOnFirstVisit: true,
    steps: [
      {
        id: 'home-sidebar-nav',
        targetSelector: '[data-tour="sidebar-nav"]',
        shape: 'rect',
        placement: 'right',
        title: '四大核心工作台',
        body: '首页日历、目标计划、AI 伴学、学习舱，极简不杂乱，覆盖从立目标到看课复盘的完整闭环。',
      },
      {
        id: 'home-hero-card',
        targetSelector: '[data-tour="home-hero"]',
        shape: 'rect',
        placement: 'bottom',
        title: '零阻力开启专注',
        body: '不想学的时候直接点「先热身 15 分钟」，低门槛进入心流，下方月历会自动记录每天的专注轨迹。',
      },
      {
        id: 'home-topbar-actions',
        targetSelector: '[data-tour="topbar-actions"]',
        shape: 'pill',
        placement: 'bottom',
        title: '随时专注 · 一键贴边',
        body: '任意页面都能一键开始专注，点「贴边伴学」可收窄到屏幕侧边，搭配外部网课或软件同步使用。',
      },
      {
        id: 'home-sidebar-settings',
        targetSelector: '[data-tour="sidebar-settings"]',
        shape: 'rect',
        placement: 'right',
        title: '模型配置 · 换肤 · 扩展 MOD',
        body: '这里配置你的 AI 大模型、切换护眼皮肤与「大字舒适」字号，还能一键安装「闪卡复盘」等开源扩展。',
      },
    ],
  },

  goals: {
    id: 'goals',
    label: '目标与计划',
    autoOnFirstVisit: true,
    steps: [
      {
        id: 'goals-list-panel',
        targetSelector: '[data-tour="goals-list"]',
        shape: 'rect',
        placement: 'right',
        title: '拆清你的学习目标',
        body: '把考研、考公、英语或技能拆成清晰目标，可设截止日期自动倒计时。',
      },
      {
        id: 'goals-actions-bar',
        targetSelector: '[data-tour="goals-actions"]',
        fallbackSelector: '[data-tour="goals-tasks"]',
        shape: 'rect',
        placement: 'bottom',
        title: 'AI 30 秒拆计划 & 专属导师',
        body: '点「AI 拆计划」勾删生成行动项；点「专属 Skill」能给不同科目装上不同的 AI 导师角色。',
      },
      {
        id: 'goals-tasks-panel',
        targetSelector: '[data-tour="goals-tasks"]',
        shape: 'rect',
        placement: 'left',
        title: '每天聚焦最多 3 件事',
        body: '不用被几十条待办吓倒，点任意任务旁的播放键即可直接带着任务进入专注。',
      },
    ],
  },

  copilot: {
    id: 'copilot',
    label: 'AI 伴学',
    autoOnFirstVisit: true,
    steps: [
      {
        id: 'copilot-mode-tabs',
        targetSelector: '[data-tour="copilot-tabs"]',
        shape: 'pill',
        placement: 'bottom',
        title: '答疑 · 认知档案 · 复盘周报',
        body: '不只聊天，平时收工沉淀的认知卡完全离线可查，还能一键生成 7/14/30 天学习复盘周报。',
      },
      {
        id: 'copilot-goal-context',
        targetSelector: '[data-tour="copilot-goal-bar"]',
        shape: 'rect',
        placement: 'bottom',
        title: '按目标自动切换上下文',
        body: '选中某个学习目标后，AI 会自动带上你该目标的认知卡与专属导师规则，更懂你的卡点。',
      },
      {
        id: 'copilot-input-box',
        targetSelector: '[data-tour="copilot-input"]',
        shape: 'rect',
        placement: 'top',
        title: '低 Token 提问 & 快捷装技能',
        body: '直接提问即可，也可以直接粘贴 Git 链接或输入 /install 零 Token 导入开源学习技能。',
      },
    ],
  },

  cabin: {
    id: 'cabin',
    label: '学习舱',
    autoOnFirstVisit: true,
    steps: [
      {
        id: 'cabin-import',
        targetSelector: '[data-tour="cabin-import-btn"]',
        shape: 'pill',
        placement: 'right',
        title: '零拷贝导入视频 / PDF / 网页课',
        body: '只登记本地路径不占额外硬盘空间，支持直接把本地视频或 PDF 拖进导入框，网页课点选平台还会自动填官网并去广告。',
      },
      {
        id: 'cabin-library',
        targetSelector: '[data-tour="cabin-resource-list"]',
        fallbackSelector: '[data-tour="cabin-stage"]',
        shape: 'rect',
        placement: 'right',
        title: '资料书签与自动记断点',
        body: '视频看到第几秒、PDF 读到第几页都会自动保存，下次点开无缝续学。',
      },
      {
        id: 'cabin-main-stage',
        targetSelector: '[data-tour="cabin-stage"]',
        shape: 'rect',
        placement: 'left',
        title: '沉浸研学主舞台',
        body: '视频支持本地流畅播放、框选板书高清放大与一键全篇总结；网页课支持「左净化窗 + 右贴边伴学」双屏联动。',
      },
      {
        id: 'cabin-right-panel',
        targetSelector: '[data-tour="cabin-side-panel"]',
        fallbackSelector: '[data-tour="cabin-stage"]',
        shape: 'rect',
        placement: 'left',
        title: '配套讲义 · 笔记 · 视觉助教',
        body: '打开资料后，右侧可对照配套 PDF 讲义、随手记带时间戳/页码的笔记，或直接截当前画面向 AI 提问。',
      },
    ],
  },

  dock: {
    id: 'dock',
    label: '贴边伴学',
    autoOnFirstVisit: true,
    steps: [
      {
        id: 'dock-focus',
        targetSelector: '[data-tour="dock-focus-bar"]',
        shape: 'rect',
        placement: 'bottom',
        padding: 4,
        title: '380px 置顶贴边伴学',
        body: '常驻屏幕侧边不挡网课，随时一键计专注、置顶、换左右边或展开回主窗口。',
      },
      {
        id: 'dock-link',
        targetSelector: '[data-tour="dock-link-window"]',
        shape: 'pill',
        placement: 'bottom',
        padding: 5,
        title: '连接电脑任意软件一键并排',
        body: '不限特定软件，选中电脑上正开着的播放器、网课客户端或网盘，一键左右严丝合缝并排。',
      },
      {
        id: 'dock-asr',
        targetSelector: '[data-tour="dock-live-asr"]',
        secondarySelector: '[data-tour-demo="dock-live-subtitle"]',
        shape: 'pill',
        placement: 'bottom',
        padding: 5,
        demoKey: 'dock-live-subtitle',
        title: '本机 0 Token 实时听课 & 抓左窗',
        body: '开启后仅在本地静默听写系统声音（不录麦克风、不花 Token），下方 1 行小字用于确认收音正常；遇难题可点「抓左窗」或直接 Ctrl+V 贴图问 AI。',
      },
      {
        id: 'dock-summary',
        targetSelector: '[data-tour="dock-live-summary-modal"]',
        shape: 'rect',
        placement: 'bottom',
        padding: 4,
        demoKey: 'dock-live-summary',
        title: '下课一键「收工复盘」讲义',
        body: '演示已为你提前呼出真实复盘弹窗！听完课停录后点「收工复盘」，即可把整节课语音文字 + 途中抓拍的板书一键整合成四段复盘讲义，并存入笔记或认知卡。',
      },
    ],
  },

  mod: {
    id: 'mod',
    label: '扩展 MOD',
    autoOnFirstVisit: false,
    steps: [
      {
        id: 'mod-header-bar',
        targetSelector: '[data-tour="mod-toolbar"]',
        shape: 'rect',
        placement: 'bottom',
        title: '强沙箱安全运行',
        body: '所有扩展 MOD 均运行在受限沙箱内、禁止外网回传数据，点「MOD 管理」可一键安装示例、导入社区 .zip 包或随时启停。',
      },
      {
        id: 'mod-iframe-stage',
        targetSelector: '[data-tour="mod-stage"]',
        shape: 'rect',
        placement: 'center',
        title: '与主题和字号无缝同步',
        body: '扩展自动继承你的皮肤主题与「大字舒适」字号，使用「闪卡复盘」时推荐在「制卡工坊」把长讲义拆成短小卡片再分类刷卡。',
      },
    ],
  },
};

/** 读取指定场景的教程配置。 */
export function getTourScene(sceneId: TourSceneId): TourSceneConfig {
  return TOUR_SCENES[sceneId];
}

/** 将当前模块 ID 与贴边状态映射为对应的教程场景 ID。 */
export function resolveSceneIdFromModule(
  activeModuleId: string,
  dockActive: boolean,
): TourSceneId {
  if (dockActive) return 'dock';
  if (activeModuleId.startsWith('mod:')) return 'mod';
  if (
    activeModuleId === 'home' ||
    activeModuleId === 'goals' ||
    activeModuleId === 'copilot' ||
    activeModuleId === 'cabin'
  ) {
    return activeModuleId;
  }
  return 'home';
}
