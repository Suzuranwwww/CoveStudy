/**
 * 前后端强契约 TypeScript 类型定义（Phase 1 + Phase 2）。
 *
 * 与后端 `app/backend/schemas.py` 及 `docs/contracts/PHASE2_API.md` 严格 1:1 逐字段对齐（红线 N-02）。
 * 全站前端页面、组件与 API 客户端统一从此文件引用接口类型，避免字段漂移。
 */

export type ThemeName = 'warm-paper' | 'minimal-crisp' | 'quiet-dark';
export type DensityName = 'comfortable' | 'compact';
export type FontScaleName = 'standard' | 'large';
export type HeroBgMode = 'auto-time' | 'custom';
export type AppBgMode = 'none' | 'custom';
export type LlmStatus = 'off' | 'idle' | 'on' | 'bad';

export const APP_BG_OPACITY_MIN = 10;
export const APP_BG_OPACITY_MAX = 70;
export const APP_BG_OPACITY_DEFAULT = 26;
export const APP_BG_BLUR_MIN = 0;
export const APP_BG_BLUR_MAX = 16;
export const APP_BG_BLUR_DEFAULT = 4;
export const APP_BG_GALLERY_MAX = 12;
export type HolidayType = '' | 'off' | 'work';

export type GoalStatus = 'active' | 'completed' | 'archived';
export type GoalStatusFilter = 'active' | 'completed' | 'archived' | 'all';
export type TaskStatus = 'todo' | 'done';
export type TaskStatusFilter = 'all' | 'todo' | 'done';
export type AiChatRole = 'user' | 'assistant';
export type AiMasteryLevel = 1 | 2 | 3;
export type SkillSourceType = 'manual' | 'upload' | 'git' | 'ai_generated';
export type ResourceType = 'video' | 'pdf' | 'web';
export type NoteAnchorType = 'time' | 'page' | 'web' | 'general';
export type AiCabinMode = 'text' | 'frame' | 'crop' | 'storyboard';
export type AiCabinSummarizeMode =
  | 'video_single'
  | 'video_chunks'
  | 'video_transcript'
  | 'pdf_range';
/** DeepSeek 及思考型模型五档思考强度（0 改表，复用 `app_settings["llm.profiles"]`）。 */
export type ReasoningEffortLevel = 'auto' | 'none' | 'low' | 'high' | 'max';
/** 选装本地离线听课引擎支持的识别语种（`auto` 自动兼容中英混讲）。 */
export type AsrLanguage = 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko';
/** 离线听课引擎现场安装阶段。 */
export type AsrInstallStage =
  | 'idle'
  | 'installing_packages'
  | 'downloading_model'
  | 'ready'
  | 'failed'
  | 'cancelled';
/** 单条视频离线语音转写任务状态。 */
export type TranscribeStatus = 'idle' | 'running' | 'done' | 'failed' | 'cancelled';

/** V1.6「专 Skill 专办」统一阈值常量（与后端 schemas.py 1:1 对齐）。 */
export const SKILL_NAME_MAX = 60;
export const SKILL_DESC_MAX = 200;
export const SKILL_INSTRUCTIONS_MAX = 6000;
export const SKILL_SOURCE_REF_MAX = 300;
export const SKILL_NEEDS_CONDENSE_CHARS = 2000;
export const SKILL_INJECT_MAX_CHARS = 1800;
export const SKILL_ACTIVE_LIMIT = 2;

/** 自定义主强调色校验正则（允许空串或标准 6 位 HEX 色值，与后端 ACCENT_PATTERN 一致）。 */
export const ACCENT_HEX_REGEX = /^$|^#[0-9a-fA-F]{6}$/;

/** 学习目标色标校验正则（标准 6 位 HEX 色值，与后端 GOAL_COLOR_PATTERN 一致）。 */
export const GOAL_COLOR_HEX_REGEX = /^#[0-9a-fA-F]{6}$/;

/** 学习目标默认色值（与后端 DEFAULT_GOAL_COLOR 一致）。 */
export const DEFAULT_GOAL_COLOR = '#227ead';

// --------------------------------------------------------------------------------------
// 一、品牌与健康检查
// --------------------------------------------------------------------------------------

/** 品牌配置真源（`GET /api/brand`）。 */
export interface BrandOut {
  code_name: string;
  display_name: string;
  window_title: string;
  tagline: string;
  version: string;
}

/** 启动探活响应（`GET /api/health`）。 */
export interface HealthOut {
  status: string;
  version: string;
  db_ready: boolean;
}

// --------------------------------------------------------------------------------------
// 二、Phase 2 · 学习目标 / 行动项 / 收工小结
// --------------------------------------------------------------------------------------

/** 学习目标完整输出（`GET/POST/PUT /api/goals`），含任务进度与累计专注聚合。 */
export interface GoalOut {
  id: number;
  title: string;
  description: string;
  color: string;
  target_date: string | null;
  current_stage: string;
  status: GoalStatus;
  sort_order: number;
  created_at: string;
  updated_at: string;
  total_tasks: number;
  completed_tasks: number;
  total_focus_mins: number;
  days_left: number | null;
}

/** 新建学习目标请求体（`POST /api/goals`）。 */
export interface GoalCreateIn {
  title: string;
  description?: string;
  color?: string;
  target_date?: string | null;
  current_stage?: string;
}

/** 学习目标局部更新请求体（`PUT /api/goals/{goal_id}`）；`target_date` 传 `""` 清空截止日。 */
export interface GoalUpdateIn {
  title?: string | null;
  description?: string | null;
  color?: string | null;
  target_date?: string | null;
  current_stage?: string | null;
  status?: GoalStatus | null;
  sort_order?: number | null;
}

/** 首页「下一个里程碑」摘要卡。 */
export interface GoalMilestoneSummaryOut {
  id: number;
  title: string;
  target_date: string | null;
  days_left: number | null;
  color: string;
  current_stage: string;
}

/** 删除学习目标响应。 */
export interface GoalDeleteOut {
  deleted: boolean;
  id: number;
}

/** 极简行动项输出（含目标标题/色值与温和顺延标记）。 */
export interface TaskOut {
  id: number;
  goal_id: number | null;
  goal_title: string;
  goal_color: string;
  title: string;
  stage_label: string;
  planned_date: string | null;
  est_mins: number;
  status: TaskStatus;
  completed_at: string | null;
  rolled_over: boolean;
  sort_order: number;
  created_at: string;
}

/** 新建单条行动项请求体（`POST /api/tasks`）。 */
export interface TaskCreateIn {
  title: string;
  goal_id?: number | null;
  stage_label?: string;
  planned_date?: string | null;
  est_mins?: number;
}

/** 批量落盘时的单条行动项（不含 id，全部新建）。 */
export interface TaskBatchItemIn {
  title: string;
  stage_label?: string;
  planned_date?: string | null;
  est_mins?: number;
}

/** 批量落盘请求体（`POST /api/tasks/batch`，供 AI 计划勾删确认后原子保存）。 */
export interface TaskBatchCreateIn {
  goal_id?: number | null;
  tasks: TaskBatchItemIn[];
}

/** 行动项局部更新请求体（`PUT /api/tasks/{task_id}`）；`planned_date` 传 `""` 清空计划日。 */
export interface TaskUpdateIn {
  title?: string | null;
  goal_id?: number | null;
  stage_label?: string | null;
  planned_date?: string | null;
  est_mins?: number | null;
  status?: TaskStatus | null;
  sort_order?: number | null;
}

/** 今日限流队列响应（`GET /api/tasks/today`，零耗能「最多 3 件事」）。 */
export interface TodayTasksOut {
  date: string;
  limit: number;
  items: TaskOut[];
  done_today_count: number;
  pending_total_count: number;
}

/** 删除行动项响应。 */
export interface TaskDeleteOut {
  deleted: boolean;
  id: number;
}

/** 费曼拷问单轮问答（AI 出题 / 用户回答 / 点评反馈）。 */
export interface FeynmanQAItem {
  question: string;
  user_answer: string;
  feedback: string;
}

/** 收工 10 秒小结与认知卡输出（`GET/POST/PUT /api/reflections`）。 */
export interface ReflectionOut {
  id: number;
  session_id: number | null;
  goal_id: number | null;
  goal_title: string;
  task_id: number | null;
  task_title: string;
  date: string;
  user_note: string;
  ai_questions: FeynmanQAItem[];
  knowledge_card: string;
  mastery_level: number;
  created_at: string;
  updated_at: string;
}

/** 新建收工小结请求体（`POST /api/reflections`）。 */
export interface ReflectionCreateIn {
  session_id?: number | null;
  goal_id?: number | null;
  task_id?: number | null;
  date?: string | null;
  user_note?: string;
  ai_questions?: FeynmanQAItem[];
  knowledge_card?: string;
  mastery_level?: number;
}

/** 收工小结局部更新请求体（`PUT /api/reflections/{reflection_id}`）。 */
export interface ReflectionUpdateIn {
  user_note?: string | null;
  ai_questions?: FeynmanQAItem[] | null;
  knowledge_card?: string | null;
  mastery_level?: number | null;
}

/** 删除收工小结响应。 */
export interface ReflectionDeleteOut {
  deleted: boolean;
  id: number;
}

/** 首页「一键续学」提示：直接带出今日队列第 1 条待办。 */
export interface ResumeHintOut {
  task_id: number;
  task_title: string;
  goal_id: number | null;
  goal_title: string;
  est_mins: number;
}

// --------------------------------------------------------------------------------------
// 三、首页汇总
// --------------------------------------------------------------------------------------

/** 未结束的专注会话（供前端刷新页面后自动恢复计时）。 */
export interface ActiveSessionOut {
  id: number;
  task_id: number | null;
  started_at: string;
  planned_mins: number;
}

/** 首页大厅实时汇总（`GET /api/home/summary`），包含 Phase 1 指标与 Phase 2 目标/行动联动。 */
export interface HomeSummaryOut {
  streak_days: number;
  today_focus_mins: number;
  total_focus_mins: number;
  completed_sessions: number;
  total_sessions: number;
  daily_goal_mins: number;
  active_session: ActiveSessionOut | null;
  next_milestone: GoalMilestoneSummaryOut | null;
  today_tasks: TaskOut[];
  resume_hint: ResumeHintOut | null;
}

// --------------------------------------------------------------------------------------
// 四、日历
// --------------------------------------------------------------------------------------

/** 日历格子上的目标截止日色条（由活跃目标截止日动态点亮）。 */
export interface MilestoneOut {
  id: number;
  title: string;
  color: string;
}

/** 月历中的单日格子数据。 */
export interface CalendarDayOut {
  date: string;
  day: number;
  in_current_month: boolean;
  is_today: boolean;
  is_weekend: boolean;
  lunar_label: string;
  is_festival: boolean;
  holiday_type: HolidayType;
  holiday_name: string;
  focus_mins: number;
  completed_sessions: number;
  goal_progress: number;
  milestones: MilestoneOut[];
  reflection_count: number;
}

/** 月历响应（固定 42 格，周一为每周第一天）。 */
export interface CalendarMonthOut {
  year: number;
  month: number;
  holiday_covered: boolean;
  daily_goal_mins: number;
  days: CalendarDayOut[];
}

/** 一条完整的专注记录（含后端权威反算的真实时长与关联任务/目标标题）。 */
export interface FocusSessionOut {
  id: number;
  task_id: number | null;
  started_at: string;
  ended_at: string | null;
  planned_mins: number;
  actual_mins: number;
  completed: boolean;
  task_title: string;
  goal_title: string;
}

/** 某一天的学习明细（`GET /api/calendar/day/{date_str}`，学习时光机）。 */
export interface CalendarDayDetailOut {
  date: string;
  lunar_label: string;
  is_festival: boolean;
  holiday_type: HolidayType;
  holiday_name: string;
  total_focus_mins: number;
  completed_sessions: number;
  sessions: FocusSessionOut[];
  reflections: ReflectionOut[];
  milestones: MilestoneOut[];
}

// --------------------------------------------------------------------------------------
// 五、专注计时
// --------------------------------------------------------------------------------------

/** 开始专注请求体（`POST /api/focus/start`）。 */
export interface FocusStartIn {
  planned_mins?: number;
  task_id?: number | null;
}

/** 开始专注响应体（`POST /api/focus/start`）。 */
export interface FocusStartOut {
  id: number;
  task_id: number | null;
  started_at: string;
  planned_mins: number;
}

/** 结束专注请求体（`POST /api/focus/{session_id}/end`）；真实时长由后端反算。 */
export interface FocusEndIn {
  completed?: boolean;
}

// --------------------------------------------------------------------------------------
// 六、系统设置与大模型
// --------------------------------------------------------------------------------------

/** 外观偏好区块。 */
export interface UiSettingsOut {
  theme: ThemeName;
  accent: string;
  density: DensityName;
  font_scale: FontScaleName;
  hero_bg_mode: HeroBgMode;
  hero_custom_bg: string;
  app_bg_mode: AppBgMode;
  app_bg_image: string;
  app_bg_gallery: string[];
  app_bg_opacity: number;
  app_bg_blur: number;
}

/** 专注偏好区块。 */
export interface FocusSettingsOut {
  daily_goal_mins: number;
  default_mins: number;
}

/** 模型配置读取态（绝不含明文 api_key）。 */
export interface LlmProfileOut {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  model: string;
  thinking_effort?: ReasoningEffortLevel;
  has_api_key: boolean;
  api_key_masked: string;
}

/** 大模型设置区块。 */
export interface LlmSettingsOut {
  active_profile_id: string;
  profiles: LlmProfileOut[];
}

/** 系统设置完整聚合结构（`GET /api/settings`）。 */
export interface SettingsOut {
  ui: UiSettingsOut;
  focus: FocusSettingsOut;
  llm: LlmSettingsOut;
}

/** 外观偏好局部更新。 */
export interface UiSettingsUpdate {
  theme?: ThemeName | null;
  accent?: string | null;
  density?: DensityName | null;
  font_scale?: FontScaleName | null;
  hero_bg_mode?: HeroBgMode | null;
  hero_custom_bg?: string | null;
  app_bg_mode?: AppBgMode | null;
  app_bg_image?: string | null;
  app_bg_opacity?: number | null;
  app_bg_blur?: number | null;
}

/** 专注偏好局部更新。 */
export interface FocusSettingsUpdate {
  daily_goal_mins?: number | null;
  default_mins?: number | null;
}

/** 模型配置写入态；`api_key` 为空或省略时保留原密钥。 */
export interface LlmProfileIn {
  id: string;
  name?: string;
  provider?: string;
  base_url?: string;
  model?: string;
  api_key?: string | null;
  thinking_effort?: ReasoningEffortLevel;
}

/** 大模型设置局部更新。 */
export interface LlmSettingsUpdate {
  active_profile_id?: string | null;
  profiles?: LlmProfileIn[] | null;
}

/** `PUT /api/settings` 请求体，三个区块均可选。 */
export interface SettingsUpdateIn {
  ui?: UiSettingsUpdate | null;
  focus?: FocusSettingsUpdate | null;
  llm?: LlmSettingsUpdate | null;
}

/** 侧边栏四态大模型健康灯（`GET /api/llm/health`）。 */
export interface LlmHealthOut {
  status: LlmStatus;
  configured: boolean;
  active_profile_name: string;
  active_model: string;
  last_ok: boolean | null;
  last_ts: string | null;
  last_latency_ms: number | null;
  last_error_code: string;
  last_model: string;
}

/** 连通性测试请求体（`POST /api/llm/test`）；全部可选。 */
export interface LlmTestIn {
  profile_id?: string | null;
  base_url?: string | null;
  api_key?: string | null;
  model?: string | null;
  provider?: string | null;
}

/** 连通性测试响应体（`POST /api/llm/test`）。 */
export interface LlmTestOut {
  ok: boolean;
  latency_ms: number;
  model: string;
  message: string;
  error_code: string;
}

/** 自定义首页学习大厅插画上传响应（`POST /api/theme/hero-wallpaper`）。 */
export interface HeroWallpaperUploadOut {
  url: string;
  ui: UiSettingsOut;
}

/** 恢复默认四时段插画响应（`DELETE /api/theme/hero-wallpaper`）。 */
export interface HeroWallpaperResetOut {
  ui: UiSettingsOut;
}

/** 自定义软件全局背景壁纸上传响应（`POST /api/theme/app-wallpapers`）。 */
export interface AppWallpaperUploadOut {
  url: string;
  ui: UiSettingsOut;
}

/** 删除或清空全局背景壁纸响应（`DELETE /api/theme/app-wallpapers*`）。 */
export interface AppWallpaperStateOut {
  ui: UiSettingsOut;
}

// --------------------------------------------------------------------------------------
// 七、Phase 2 · 低 Token AI 引擎（`/api/ai/*`）
// --------------------------------------------------------------------------------------

/** 30 秒极简拆计划请求体（`POST /api/ai/plan-breakdown`，严格只读不写库）。 */
export interface AiPlanBreakdownIn {
  goal_id?: number | null;
  goal_title: string;
  description?: string;
  target_date?: string | null;
  daily_mins?: number;
  current_level?: string;
}

/** AI 拆解出的单条可执行微行动（尚未落盘，供用户勾删确认）。 */
export interface AiPlanTaskItemOut {
  title: string;
  stage_label: string;
  est_mins: number;
  day_offset: number;
}

/** 30 秒极简拆计划响应体。 */
export interface AiPlanBreakdownOut {
  stage_summary: string;
  tasks: AiPlanTaskItemOut[];
  latency_ms: number;
  total_tokens: number;
}

/** 费曼拷打出题请求体（`POST /api/ai/feynman/probe`）。 */
export interface AiFeynmanProbeIn {
  user_note: string;
  reflection_id?: number | null;
  goal_id?: number | null;
  task_id?: number | null;
}

/** 费曼拷打出题响应体（1~2 个精准追问）。 */
export interface AiFeynmanProbeOut {
  diagnosis: string;
  questions: string[];
  latency_ms: number;
  total_tokens: number;
}

/** 费曼验收单题问答输入。 */
export interface AiFeynmanQAPairIn {
  question: string;
  user_answer?: string;
}

/** 费曼评估与核心认知卡提炼请求体（`POST /api/ai/feynman/evaluate`）。 */
export interface AiFeynmanEvaluateIn {
  user_note: string;
  qa_pairs: AiFeynmanQAPairIn[];
  reflection_id?: number | null;
  goal_id?: number | null;
}

/** 费曼评估与核心认知卡响应体；传入 `reflection_id` 时后端已自动回写。 */
export interface AiFeynmanEvaluateOut {
  mastery_level: AiMasteryLevel;
  feedback_list: string[];
  knowledge_card: string;
  gap_tip: string;
  latency_ms: number;
  total_tokens: number;
}

/** 伴学对话单条历史消息。 */
export interface AiChatMessageIn {
  role: AiChatRole;
  content: string;
}

/** 目标上下文伴学答疑请求体（`POST /api/ai/chat`）。 */
export interface AiChatIn {
  message: string;
  goal_id?: number | null;
  history?: AiChatMessageIn[];
  image_data_url?: string | null;
  thinking_effort?: ReasoningEffortLevel | null;
}

/** 目标上下文伴学答疑响应体（含透明上下文与完整技能包翻阅痕迹）。 */
export interface AiChatOut {
  reply: string;
  context_used: string;
  latency_ms: number;
  total_tokens: number;
  /** 本次回复实际预加载或 AI 自主翻阅的参考文件相对路径（去重保序） */
  skill_references_used: string[];
  /** 若本次消息命中 Skill 斜杠命令，返回命令名（不含前导 `/`），否则空串 */
  active_command: string;
}

/** 自动复盘周报请求体（`POST /api/ai/weekly-review`）。 */
export interface AiWeeklyReviewIn {
  days?: number;
}

/** 周报统计摘要中的单个目标进展。 */
export interface AiWeeklyReviewGoalProgressOut {
  id: number;
  title: string;
  current_stage: string;
  completed_tasks: number;
  total_tasks: number;
  total_focus_mins: number;
  days_left: number | null;
}

/** 周报 Python 侧 0 Token 本地聚合统计摘要。 */
export interface AiWeeklyReviewStatsSummaryOut {
  days?: number;
  start_date?: string;
  end_date?: string;
  total_focus_mins?: number;
  completed_sessions?: number;
  total_sessions?: number;
  active_days?: number;
  avg_daily_mins?: number;
  streak_days?: number;
  completed_tasks?: number;
  reflections_count?: number;
  active_goals_count?: number;
  goals_progress?: AiWeeklyReviewGoalProgressOut[];
  [key: string]: unknown;
}

/** 自动复盘周报响应体。 */
export interface AiWeeklyReviewOut {
  period_label: string;
  stats_summary: AiWeeklyReviewStatsSummaryOut;
  highlights: string[];
  bottlenecks: string[];
  next_week_tips: string[];
  latency_ms: number;
  total_tokens: number;
}

// --------------------------------------------------------------------------------------
// 七（续）、Phase 2 · V1.6「专 Skill 专办」与 V2.1 Agent Skill 2.0 完整技能包
// --------------------------------------------------------------------------------------

/** Skill 2.0 完整包内单份参考文档元信息（只读浏览与按需翻书白名单条目）。 */
export interface SkillReferenceMetaOut {
  path: string;
  title: string;
  hint: string;
  chars: number;
}

/** 完整包斜杠命令摘要（不含前导 `/`）。 */
export interface SkillCommandSummaryOut {
  name: string;
  description: string;
}

/** 完整包斜杠命令完整内容（Markdown 模板 + 关联必读参考文档）。 */
export interface SkillCommandDetailOut extends SkillCommandSummaryOut {
  template: string;
  preferred_references: string[];
}

/** 多 Skill 仓库中的单个候选技能包（供前端切换预览与勾选批量安装）。 */
export interface SkillCandidateOut {
  subpath: string;
  name: string;
  description: string;
  instructions: string;
  raw_char_count: number;
  truncated: boolean;
  needs_condense: boolean;
  is_bundle: boolean;
  bundle_token: string;
  reference_count: number;
  command_count: number;
  total_package_chars: number;
  reference_files: SkillReferenceMetaOut[];
  commands: SkillCommandSummaryOut[];
  ignored_scripts: string[];
}

/** 完整技能包只读浏览索引（`GET /api/skills/{skill_id}/files`）。 */
export interface SkillPackageFilesOut {
  skill_id: number;
  is_bundle: boolean;
  root_chars: number;
  total_chars: number;
  references: SkillReferenceMetaOut[];
  commands: SkillCommandDetailOut[];
  ignored_scripts: string[];
}

/** 完整技能包单份文件正文（`GET /api/skills/{skill_id}/files/content`）。 */
export interface SkillFileContentOut {
  path: string;
  title: string;
  chars: number;
  content: string;
}

/** Skill 完整输出（`GET/POST/PUT /api/skills`），含字数、浓缩提醒与完整包透明字段。 */
export interface SkillOut {
  id: number;
  name: string;
  description: string;
  instructions: string;
  source_type: SkillSourceType;
  source_ref: string;
  char_count: number;
  needs_condense: boolean;
  bound_goal_ids: number[];
  created_at: string;
  updated_at: string;
  is_bundle: boolean;
  reference_count: number;
  command_count: number;
  total_package_chars: number;
  commands: SkillCommandSummaryOut[];
}

/** 新建 Skill 请求体（`POST /api/skills`）；传 `bind_goal_id` 同事务绑定，`bundle_token` 落地完整包。 */
export interface SkillCreateIn {
  name: string;
  description?: string;
  instructions: string;
  source_type?: SkillSourceType;
  source_ref?: string;
  bind_goal_id?: number | null;
  bundle_token?: string;
}

/** Skill 局部更新请求体（`PUT /api/skills/{skill_id}`）。 */
export interface SkillUpdateIn {
  name?: string | null;
  description?: string | null;
  instructions?: string | null;
}

/** 本地上传解析 / Git 拉取统一预览响应（只读不写库，完整包附带参考库、命令与多技能候选）。 */
export interface SkillPreviewOut {
  name: string;
  description: string;
  instructions: string;
  source_type: SkillSourceType;
  source_ref: string;
  raw_char_count: number;
  truncated: boolean;
  needs_condense: boolean;
  is_bundle: boolean;
  bundle_token: string;
  reference_files: SkillReferenceMetaOut[];
  commands: SkillCommandSummaryOut[];
  ignored_scripts: string[];
  total_package_chars: number;
  discovered_skills: SkillCandidateOut[];
}

/** 粘贴 Git 命令或 GitHub 链接拉取预览请求体（`POST /api/skills/fetch-git`）。 */
export interface SkillFetchGitIn {
  command_or_url: string;
}

/** 目标下已绑定的 Skill 条目（`GET/PUT/POST /api/goals/{goal_id}/skills`）。 */
export interface GoalSkillOut {
  goal_id: number;
  skill_id: number;
  enabled: boolean;
  created_at: string;
  skill: SkillOut;
}

/** 原子替换目标 Skill 绑定列表请求体（去重保序，最多 2 个）。 */
export interface GoalSkillsBindIn {
  skill_ids: number[];
}

/** 删除 Skill 本体响应（`DELETE /api/skills/{skill_id}`）。 */
export interface SkillDeleteOut {
  deleted: boolean;
  id: number;
}

/** 解绑目标与 Skill 响应（`DELETE /api/goals/{goal_id}/skills/{skill_id}`，绝不删本体）。 */
export interface GoalSkillUnbindOut {
  unbound: boolean;
  goal_id: number;
  skill_id: number;
}

/** 通道 ③：AI 现场定制生成目标专属 Skill 请求体（`POST /api/ai/skills/generate`）。 */
export interface AiSkillGenerateIn {
  requirement: string;
  goal_id?: number | null;
  goal_title?: string;
}

/** 通道 ③：AI 一键浓缩超长文档请求体（`POST /api/ai/skills/condense`）。 */
export interface AiSkillCondenseIn {
  raw_text: string;
  name?: string;
}

/** 通道 ③：AI 现场定制 / 一键浓缩统一草案响应（只读不写库）。 */
export interface AiSkillDraftOut {
  name: string;
  description: string;
  instructions: string;
  latency_ms: number;
  total_tokens: number;
}

// --------------------------------------------------------------------------------------
// 八、前端全站专注入口传参契约（供首页 / 目标页 / 专注台统一共享）
// --------------------------------------------------------------------------------------

/** 全站专注启动对象入参（支持携带任务与目标上下文一键开干）。 */
export interface FocusStartOptions {
  /** 计划专注分钟数（未传且 autoStart 时回落默认专注时长） */
  presetMins?: number;
  /** 可选关联的微行动 ID */
  taskId?: number | null;
  /** 可选展示在专注台顶部的任务标题 */
  taskTitle?: string;
  /** 可选展示在专注台顶部的所属目标标题 */
  goalTitle?: string;
  /** 是否跳过准备态直接调用后端开局进入专注进行态 */
  autoStart?: boolean;
}

/**
 * 全站专注入口兼容入参：
 * - `undefined`：打开准备态（或恢复进行中会话）；
 * - `number`（如 `15`）：热身一键开局，100% 向后兼容 Phase 1；
 * - `FocusStartOptions`：携带任务上下文一键续学或预填开启。
 */
export type FocusLaunchInput = number | FocusStartOptions;

// --------------------------------------------------------------------------------------
// 九、Phase 3 · 学习舱资料库、时间戳/页码笔记与低 Token 多模态视觉助教（PHASE3_CABIN_API.md）
// --------------------------------------------------------------------------------------

/** 学习资料完整输出（`GET/POST/PUT /api/resources`）。 */
export interface ResourceOut {
  id: number;
  goal_id: number | null;
  goal_title: string;
  goal_color: string;
  resource_type: ResourceType;
  title: string;
  source_path: string;
  subtitle_path: string;
  progress_value: number;
  total_value: number;
  purify_css: string;
  file_exists: boolean;
  has_subtitle: boolean;
  note_count: number;
  last_opened_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 登记学习资料请求体（`POST /api/resources`）。 */
export interface ResourceCreateIn {
  resource_type: ResourceType;
  source_path: string;
  title?: string;
  goal_id?: number | null;
  subtitle_path?: string;
  purify_css?: string;
}

/** 学习资料局部更新请求体（`PUT /api/resources/{resource_id}`）。 */
export interface ResourceUpdateIn {
  title?: string | null;
  goal_id?: number | null;
  source_path?: string | null;
  subtitle_path?: string | null;
  purify_css?: string | null;
  progress_value?: number | null;
  total_value?: number | null;
  touch_opened?: boolean;
}

/** 高频断点保存请求体（`PUT /api/resources/{resource_id}/progress`）。 */
export interface ResourceProgressIn {
  progress_value: number;
  total_value?: number | null;
}

/** 删除资料书签响应（只删数据库书签与笔记，绝不删磁盘原文件）。 */
export interface ResourceDeleteOut {
  deleted: boolean;
  id: number;
}

/** 单条字幕时间段摘录。 */
export interface ResourceContextSegmentOut {
  start: number;
  end: number;
  label: string;
  text: string;
}

/** 0 Token 上下文抽取响应（`GET /api/resources/{resource_id}/context`）。 */
export interface ResourceContextOut {
  resource_id: number;
  resource_type: ResourceType;
  at: number;
  has_text: boolean;
  is_scanned_hint: boolean;
  source_label: string;
  page: number | null;
  total_pages: number | null;
  text: string;
  segments: ResourceContextSegmentOut[];
}

/** 时间戳 / 页码学习笔记输出。 */
export interface ResourceNoteOut {
  id: number;
  resource_id: number;
  goal_id: number | null;
  anchor_type: NoteAnchorType;
  anchor_value: number;
  anchor_label: string;
  content: string;
  quote_text: string;
  created_at: string;
  updated_at: string;
}

/** 新建学习笔记请求体（`POST /api/resources/{resource_id}/notes`）。 */
export interface ResourceNoteCreateIn {
  content: string;
  anchor_type?: NoteAnchorType | null;
  anchor_value?: number;
  anchor_label?: string;
  quote_text?: string;
}

/** 局部更新学习笔记请求体（`PUT /api/notes/{note_id}`）。 */
export interface ResourceNoteUpdateIn {
  content?: string | null;
  anchor_value?: number | null;
  anchor_label?: string | null;
  quote_text?: string | null;
}

/** 删除学习笔记响应（`DELETE /api/notes/{note_id}`）。 */
export interface ResourceNoteDeleteOut {
  deleted: boolean;
  id: number;
}

/** 智能分镜单格编号与时间戳映射项。 */
export interface AiStoryboardCellIn {
  index: number;
  timestamp: number;
  label: string;
}

/** 学习舱多模态低 Token 视觉助教请求体（`POST /api/ai/cabin-ask`）。 */
export interface AiCabinAskIn {
  resource_id: number;
  question: string;
  mode?: AiCabinMode;
  anchor_value?: number;
  image_data_url?: string | null;
  cell_manifest?: AiStoryboardCellIn[];
  extra_context?: string;
  history?: AiChatMessageIn[];
  handout_resource_id?: number | null;
  handout_page?: number | null;
  thinking_effort?: ReasoningEffortLevel | null;
}

/** 学习舱多模态低 Token 视觉助教响应体。 */
export interface AiCabinAskOut {
  reply: string;
  context_used: string;
  mode: AiCabinMode;
  latency_ms: number;
  total_tokens: number;
}

// --------------------------------------------------------------------------------------
// 十、Phase 3 · T3.1c 配套 PDF 讲义绑定、PDF 区间抽取与全篇课程总结流水线
// --------------------------------------------------------------------------------------

/** 视频配套 PDF 讲义查询 / 绑定响应（`GET/PUT /api/resources/{id}/handout`）。 */
export interface ResourceHandoutOut {
  resource_id: number;
  handout_id: number | null;
  handout: ResourceOut | null;
}

/** 视频绑定或解绑配套 PDF 讲义请求体（`handout_id: null` 表示解绑）。 */
export interface ResourceHandoutBindIn {
  handout_id: number | null;
}

/** 单条资料的全篇课程总结本地持久化缓存对象。 */
export interface ResourceSummaryCacheOut {
  resource_id: number;
  summary_markdown: string;
  span_label: string;
  mode_label: string;
  context_used: string;
  total_tokens: number;
  latency_ms: number;
  updated_at: string;
}

/** 清空单条资料全篇总结本地缓存响应。 */
export interface ResourceSummaryDeleteOut {
  deleted: boolean;
  resource_id: number;
}

/** PDF 区间 0 Token 文本抽取响应（单次最多 30 页、总字数 ≤ 6000 字）。 */
export interface PdfPagesTextOut {
  resource_id: number;
  start_page: number;
  end_page: number;
  total_pages: number;
  extracted_pages: number;
  scanned_pages: number[];
  has_text: boolean;
  source_label: string;
  text: string;
}

/** 长视频单段分窗提炼请求体（`POST /api/ai/cabin-summarize-chunk`）。 */
export interface AiCabinSummarizeChunkIn {
  resource_id: number;
  window_index: number;
  total_windows: number;
  start_sec: number;
  end_sec: number;
  image_data_url?: string | null;
  cell_manifest?: AiStoryboardCellIn[];
  handout_resource_id?: number | null;
  handout_page?: number | null;
  include_handout?: boolean;
  thinking_effort?: ReasoningEffortLevel | null;
}

/** 长视频单段分窗提炼响应体。 */
export interface AiCabinSummarizeChunkOut {
  window_index: number;
  span_label: string;
  chunk_summary: string;
  latency_ms: number;
  total_tokens: number;
}

/** 全篇课程总结最终汇总 / 短视频一步总结 / 精准听课复盘 / PDF 章节总结请求体（`POST /api/ai/cabin-summarize-full`）。 */
export interface AiCabinSummarizeFullIn {
  resource_id: number;
  span_label?: string;
  mode: AiCabinSummarizeMode;
  image_data_url?: string | null;
  extra_images?: string[];
  cell_manifest?: AiStoryboardCellIn[];
  start_sec?: number | null;
  end_sec?: number | null;
  chunk_summaries?: string[];
  start_page?: number | null;
  end_page?: number | null;
  handout_resource_id?: number | null;
  handout_page?: number | null;
  include_handout?: boolean;
  prior_tokens?: number;
  prior_latency_ms?: number;
  thinking_effort?: ReasoningEffortLevel | null;
}

// --------------------------------------------------------------------------------------
// 十一、Phase 3 · T3.1d/e 选装离线听课引擎（SenseVoice 230MB）与单视频流式转写
// --------------------------------------------------------------------------------------

/** 一键安装离线听课引擎请求体（`POST /api/asr/install`）。 */
export interface AsrInstallIn {
  model_name?: string;
}

/** 离线听课引擎状态响应（`GET /api/asr/status`，仅返回相对展示路径）。 */
export interface AsrEngineStatusOut {
  engine_name: string;
  packages_installed: boolean;
  model_ready: boolean;
  ready: boolean;
  installing: boolean;
  stage: AsrInstallStage;
  progress_pct: number;
  downloaded_mb: number;
  total_mb: number;
  model_name: string;
  model_size_mb: number;
  install_dir: string;
  log_tail: string[];
  error: string;
}

/** 卸载本地语音模型释放空间响应（`DELETE /api/asr/model`）。 */
export interface AsrModelDeleteOut {
  deleted: boolean;
  freed_mb: number;
}

/** 单视频离线语音转字幕请求体（`POST /api/resources/{id}/transcribe`）。 */
export interface ResourceTranscribeIn {
  language?: AsrLanguage;
  force?: boolean;
}

/** 单视频离线语音转字幕任务状态（`POST/GET /api/resources/{id}/transcribe*`）。 */
export interface TranscribeJobOut {
  resource_id: number;
  status: TranscribeStatus;
  progress_pct: number;
  current_sec: number;
  total_sec: number;
  segment_count: number;
  reused_existing: boolean;
  subtitle_path: string;
  error: string;
}

// --------------------------------------------------------------------------------------
// 十二、Phase 3 · T3.2 网页净化规则预设库与域名自定义覆盖（PHASE3_WEB_DOCK_API.md）
// --------------------------------------------------------------------------------------

/** 单域名自定义净化 CSS 最大字符数（与后端 schemas.py 1:1 对齐）。 */
export const PURIFY_DOMAIN_CSS_MAX = 4000;

/** 单条网页净化预设（内置 7 套精选规则；域名存在自定义覆盖时 `css` 返回覆盖后规则）。 */
export interface PurifyPresetItemOut {
  domain: string;
  name: string;
  description: string;
  css: string;
  is_builtin: boolean;
  has_custom_override: boolean;
}

/** 网页净化规则预设库响应（`GET /api/resources/purify-presets`）。 */
export interface PurifyPresetsOut {
  presets: PurifyPresetItemOut[];
  custom_rules: Record<string, string>;
}

/** 保存或清空域名自定义净化规则请求体（`PUT /api/resources/purify-presets/{domain}`）。 */
export interface PurifyDomainRuleIn {
  css: string;
}

/** 域名自定义净化规则保存结果。 */
export interface PurifyDomainRuleOut {
  domain: string;
  css: string;
  is_custom: boolean;
}

// --------------------------------------------------------------------------------------
// 十三、Phase 3 · T3.2c/d WASAPI 系统声音实时听课与下课一键复盘（PHASE3_EXTERNAL_LIVE_API.md）
// --------------------------------------------------------------------------------------

/** 实时听课下课复盘补充要点字数上限（与后端 schemas.py 1:1 对齐）。 */
export const LIVE_SUMMARY_NOTES_MAX = 1500;

/** 实时听写的单条滚动字幕（`MM:SS` 标签由后端统一格式化）。 */
export interface LiveAsrSegmentOut {
  start: number;
  end: number;
  label: string;
  text: string;
}

/** WASAPI 实时听课状态响应（`GET /api/asr/live/status`，绝不返回本机绝对路径）。 */
export interface LiveAsrStatusOut {
  audio_pkg_installed: boolean;
  asr_engine_ready: boolean;
  ready: boolean;
  installing_audio: boolean;
  recording: boolean;
  language: AsrLanguage;
  device_name: string;
  elapsed_sec: number;
  segment_count: number;
  transcript_chars: number;
  recent_segments: LiveAsrSegmentOut[];
  error: string;
}

/** 开启系统声音实时听课请求体（`POST /api/asr/live/start`）。 */
export interface LiveAsrStartIn {
  language?: AsrLanguage;
  clear_previous?: boolean;
}

/** 实时听课下课一键复盘总结请求体（`POST /api/ai/live-summarize`）。 */
export interface AiLiveSummarizeIn {
  title?: string;
  goal_id?: number | null;
  extra_images?: string[];
  extra_notes?: string;
  thinking_effort?: ReasoningEffortLevel | null;
}

/** 实时听课复盘讲义响应体（四段学霸讲义 + 透明上下文与真实 Token）。 */
export interface AiLiveSummarizeOut {
  summary_markdown: string;
  segment_count: number;
  elapsed_sec: number;
  context_used: string;
  latency_ms: number;
  total_tokens: number;
}

// --------------------------------------------------------------------------------------
// 十四、Phase 3 · T3.3 开源 MOD 插件生态（零 L3 改表 / 纯 Web 静态资产沙箱）
// --------------------------------------------------------------------------------------

/** SDK v1.1 唯一允许的 8 个权限标识（与后端 schemas.py 1:1 对齐）。 */
export type PluginPermission =
  | 'theme'
  | 'storage'
  | 'read:goals'
  | 'read:reflections'
  | 'read:notes'
  | 'write:toast'
  | 'clipboard:write'
  | 'ai:flashcards';

/** 单 MOD 隔离 KV 存储 UTF-8 字节上限（2 MB，与后端 1:1 对齐）。 */
export const PLUGIN_STORAGE_MAX_BYTES = 2097152;

/** 单个 MOD 的展示与运行信息（`GET /api/plugins` 条目 / 单条详情 / 启停回包）。 */
export interface PluginInfoOut {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  entry: string;
  icon: string;
  permissions: string[];
  min_app_version: string;
  enabled: boolean;
  valid: boolean;
  error: string;
  is_bundled_sample: boolean;
  entry_url: string;
  file_count: number;
  size_kb: number;
}

/** 随开源仓库分发的内置官方示例 MOD（未安装也可展示一键安装引导）。 */
export interface BundledSampleOut {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  icon: string;
  permissions: string[];
  installed: boolean;
}

/** MOD 列表响应（对外只暴露 `data/plugins` 相对标签，绝不返回本机绝对路径）。 */
export interface PluginListOut {
  plugins_dir_label: string;
  plugins: PluginInfoOut[];
  bundled_samples: BundledSampleOut[];
}

/** 一键安装内置官方示例 MOD 请求体（`POST /api/plugins/install-sample`）。 */
export interface PluginInstallSampleIn {
  sample_id?: string;
  enable?: boolean;
  overwrite?: boolean;
}

/** MOD 启停请求体（`PUT /api/plugins/{mod_id}/enabled`）。 */
export interface PluginEnabledIn {
  enabled: boolean;
}

/** 卸载 MOD 响应（`DELETE /api/plugins/{mod_id}`）。 */
export interface PluginDeleteOut {
  deleted: boolean;
  id: string;
  cleared_storage: boolean;
}

/** 单 MOD 隔离 KV 存储响应（`GET/PUT /api/plugins/{mod_id}/storage`，上限 2 MB）。 */
export interface PluginStorageOut {
  mod_id: string;
  data: Record<string, unknown>;
  size_bytes: number;
}

/** 单 MOD 隔离 KV 存储写入请求体（`PUT /api/plugins/{mod_id}/storage`）。 */
export interface PluginStorageUpdateIn {
  data: Record<string, unknown>;
}

// --------------------------------------------------------------------------------------
// 十五、Phase 3 · T3.3c/d 结构化 AI 拆卡（SDK v1.1 `ai:flashcards` 权限对应端点）
// --------------------------------------------------------------------------------------

/** AI 拆卡题型偏好（与后端 schemas.py 1:1 对齐）。 */
export type FlashcardStyle = 'mixed' | 'qa' | 'choice';

/** 单张原子闪卡题型（与后端 schemas.py 1:1 对齐）。 */
export type FlashcardType = 'qa' | 'choice';

export const AI_FLASHCARD_SOURCE_MIN = 10;
export const AI_FLASHCARD_SOURCE_MAX = 10000;
export const AI_FLASHCARD_DECK_NAME_MAX = 60;
export const AI_FLASHCARD_MAX_CARDS_MIN = 3;
export const AI_FLASHCARD_MAX_CARDS_MAX = 30;

/** 结构化 AI 拆卡请求体（`POST /api/ai/generate-flashcards`，只读不写库）。 */
export interface AiFlashcardsGenerateIn {
  source_text: string;
  deck_name?: string;
  card_style?: FlashcardStyle;
  max_cards?: number;
  goal_id?: number | null;
  thinking_effort?: ReasoningEffortLevel | null;
}

/** 单张原子闪卡（`choice` 卡携带 2~4 个选项与正确下标，`qa` 卡两项为空）。 */
export interface GeneratedFlashcardItem {
  type: FlashcardType;
  front: string;
  back: string;
  options: string[];
  answer_index: number | null;
  hint: string;
  tag: string;
}

/** 结构化 AI 拆卡响应体（原子短卡列表 + 真实 Token 与耗时）。 */
export interface AiFlashcardsGenerateOut {
  cards: GeneratedFlashcardItem[];
  total_tokens: number;
  latency_ms: number;
}


