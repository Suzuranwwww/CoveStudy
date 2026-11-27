"""接口数据模型（Pydantic）。

Phase 1 与 `05_PHASE1_API_CONTRACT.md` 严格 1:1 对齐；Phase 2 新增目标 / 行动项 / 收工小结
及 `/api/ai/*` 低 Token AI 引擎接口与 `docs/contracts/PHASE2_API.md` 严格对齐，前端
`frontend/src/types/api.ts` 按此文件逐字段映射（红线 `N-02`）。
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

ThemeName = Literal["warm-paper", "minimal-crisp", "quiet-dark"]
DensityName = Literal["comfortable", "compact"]
FontScaleName = Literal["standard", "large"]
HeroBgMode = Literal["auto-time", "custom"]
AppBgMode = Literal["none", "custom"]
LlmStatus = Literal["off", "idle", "on", "bad"]

APP_BG_OPACITY_MIN = 10
APP_BG_OPACITY_MAX = 70
APP_BG_OPACITY_DEFAULT = 26
APP_BG_BLUR_MIN = 0
APP_BG_BLUR_MAX = 16
APP_BG_BLUR_DEFAULT = 4

# Phase 3 · T3.1d：DeepSeek & 思考型模型五档思考强度（0 改表，复用 app_settings["llm.profiles"]）
ReasoningEffortLevel = Literal["auto", "none", "low", "high", "max"]
# 选装离线听课引擎支持的识别语种（auto 兼容中英混讲）
AsrLanguage = Literal["auto", "zh", "en", "yue", "ja", "ko"]

GoalStatus = Literal["active", "completed", "archived"]
GoalStatusFilter = Literal["active", "completed", "archived", "all"]
TaskStatus = Literal["todo", "done"]
TaskStatusFilter = Literal["all", "todo", "done"]

ACCENT_PATTERN = r"^$|^#[0-9a-fA-F]{6}$"
GOAL_COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"
DEFAULT_GOAL_COLOR = "#227ead"

TASK_EST_MINS_MIN = 5
TASK_EST_MINS_MAX = 240
REFLECTION_MASTERY_MIN = 0
REFLECTION_MASTERY_MAX = 3


# --------------------------------------------------------------------------------------
# 一、品牌与健康检查
# --------------------------------------------------------------------------------------

class BrandOut(BaseModel):
    """品牌配置真源（`GET /api/brand`）。"""

    code_name: str
    display_name: str
    window_title: str
    tagline: str
    version: str


class HealthOut(BaseModel):
    """启动探活响应（`GET /api/health`）。"""

    status: str = "ok"
    version: str
    db_ready: bool


# --------------------------------------------------------------------------------------
# 二、Phase 2 · 学习目标 / 行动项 / 收工小结
# --------------------------------------------------------------------------------------

class GoalOut(BaseModel):
    """学习目标完整输出（`GET/POST/PUT /api/goals`），含任务进度与专注聚合。"""

    id: int
    title: str
    description: str = ""
    color: str = DEFAULT_GOAL_COLOR
    target_date: str | None = None
    current_stage: str = ""
    status: GoalStatus = "active"
    sort_order: int = 0
    created_at: str = ""
    updated_at: str = ""
    total_tasks: int = 0
    completed_tasks: int = 0
    total_focus_mins: int = 0
    days_left: int | None = None


class GoalCreateIn(BaseModel):
    """新建学习目标请求体。"""

    title: str = Field(min_length=1, max_length=80)
    description: str = ""
    color: str = Field(default=DEFAULT_GOAL_COLOR, pattern=GOAL_COLOR_PATTERN)
    target_date: str | None = None
    current_stage: str = ""


class GoalUpdateIn(BaseModel):
    """学习目标局部更新；`target_date` 传 `""` 表示清空截止日。"""

    title: str | None = Field(default=None, min_length=1, max_length=80)
    description: str | None = None
    color: str | None = Field(default=None, pattern=GOAL_COLOR_PATTERN)
    target_date: str | None = None
    current_stage: str | None = None
    status: GoalStatus | None = None
    sort_order: int | None = None


class GoalMilestoneSummaryOut(BaseModel):
    """首页「下一个里程碑」摘要卡。"""

    id: int
    title: str
    target_date: str | None = None
    days_left: int | None = None
    color: str = DEFAULT_GOAL_COLOR
    current_stage: str = ""


class TaskOut(BaseModel):
    """极简行动项输出（含目标标题/色值与温和顺延标记）。"""

    id: int
    goal_id: int | None = None
    goal_title: str = ""
    goal_color: str = ""
    title: str
    stage_label: str = ""
    planned_date: str | None = None
    est_mins: int = 25
    status: TaskStatus = "todo"
    completed_at: str | None = None
    rolled_over: bool = False
    sort_order: int = 0
    created_at: str = ""


class TaskCreateIn(BaseModel):
    """新建单条行动项请求体。"""

    title: str = Field(min_length=1, max_length=120)
    goal_id: int | None = None
    stage_label: str = ""
    planned_date: str | None = None
    est_mins: int = Field(default=25, ge=TASK_EST_MINS_MIN, le=TASK_EST_MINS_MAX)


class TaskBatchItemIn(BaseModel):
    """批量落盘时的单条行动项（不含 id，全部新建）。"""

    title: str = Field(min_length=1, max_length=120)
    stage_label: str = ""
    planned_date: str | None = None
    est_mins: int = Field(default=25, ge=TASK_EST_MINS_MIN, le=TASK_EST_MINS_MAX)


class TaskBatchCreateIn(BaseModel):
    """批量落盘请求体（AI 计划勾删后一键保存，单事务原子写入）。"""

    goal_id: int | None = None
    tasks: list[TaskBatchItemIn] = Field(min_length=1, max_length=50)


class TaskUpdateIn(BaseModel):
    """行动项局部更新；`planned_date` 传 `""` 表示清空日期。"""

    title: str | None = Field(default=None, min_length=1, max_length=120)
    goal_id: int | None = None
    stage_label: str | None = None
    planned_date: str | None = None
    est_mins: int | None = Field(default=None, ge=TASK_EST_MINS_MIN, le=TASK_EST_MINS_MAX)
    status: TaskStatus | None = None
    sort_order: int | None = None


class TodayTasksOut(BaseModel):
    """今日限流队列（零耗能「最多 3 件事」）。"""

    date: str
    limit: int = 3
    items: list[TaskOut] = Field(default_factory=list)
    done_today_count: int = 0
    pending_total_count: int = 0


class TaskDeleteOut(BaseModel):
    """删除行动项响应。"""

    deleted: bool = True
    id: int


class GoalDeleteOut(BaseModel):
    """删除学习目标响应。"""

    deleted: bool = True
    id: int


class FeynmanQAItem(BaseModel):
    """费曼拷问单轮问答（AI 出题 / 用户回答 / 点评反馈）。"""

    question: str = ""
    user_answer: str = ""
    feedback: str = ""


class ReflectionOut(BaseModel):
    """收工 10 秒小结与认知卡输出（`ai_questions` 已由 JSON 反序列化为强类型数组）。"""

    id: int
    session_id: int | None = None
    goal_id: int | None = None
    goal_title: str = ""
    task_id: int | None = None
    task_title: str = ""
    date: str
    user_note: str = ""
    ai_questions: list[FeynmanQAItem] = Field(default_factory=list)
    knowledge_card: str = ""
    mastery_level: int = REFLECTION_MASTERY_MIN
    created_at: str = ""
    updated_at: str = ""


class ReflectionCreateIn(BaseModel):
    """新建收工小结请求体；只传 `task_id` 时后端自动补全所属 `goal_id`。"""

    session_id: int | None = None
    goal_id: int | None = None
    task_id: int | None = None
    date: str | None = None
    user_note: str = Field(default="", max_length=2000)
    ai_questions: list[FeynmanQAItem] = Field(default_factory=list)
    knowledge_card: str = ""
    mastery_level: int = Field(default=REFLECTION_MASTERY_MIN, ge=REFLECTION_MASTERY_MIN, le=REFLECTION_MASTERY_MAX)


class ReflectionUpdateIn(BaseModel):
    """收工小结局部更新（AI 评估后回写认知卡与掌握度）。"""

    user_note: str | None = Field(default=None, max_length=2000)
    ai_questions: list[FeynmanQAItem] | None = None
    knowledge_card: str | None = None
    mastery_level: int | None = Field(
        default=None, ge=REFLECTION_MASTERY_MIN, le=REFLECTION_MASTERY_MAX
    )


class ReflectionDeleteOut(BaseModel):
    """删除收工小结响应。"""

    deleted: bool = True
    id: int


class ResumeHintOut(BaseModel):
    """首页「一键续学」提示：直接带出今日队列第 1 条待办。"""

    task_id: int
    task_title: str
    goal_id: int | None = None
    goal_title: str = ""
    est_mins: int = 25


# --------------------------------------------------------------------------------------
# 三、首页汇总
# --------------------------------------------------------------------------------------

class ActiveSessionOut(BaseModel):
    """未结束的专注会话（供前端刷新后恢复计时）。"""

    id: int
    task_id: int | None = None
    started_at: str
    planned_mins: int


class HomeSummaryOut(BaseModel):
    """首页大厅汇总（`GET /api/home/summary`），保留 Phase 1 全部字段并追加 Phase 2 扩展。"""

    streak_days: int
    today_focus_mins: int
    total_focus_mins: int
    completed_sessions: int
    total_sessions: int
    daily_goal_mins: int
    active_session: ActiveSessionOut | None = None
    next_milestone: GoalMilestoneSummaryOut | None = None
    today_tasks: list[TaskOut] = Field(default_factory=list)
    resume_hint: ResumeHintOut | None = None


# --------------------------------------------------------------------------------------
# 四、日历
# --------------------------------------------------------------------------------------

class MilestoneOut(BaseModel):
    """日历格子上的目标色条（Phase 2 起由活跃目标截止日真实点亮）。"""

    id: int
    title: str
    color: str


class CalendarDayOut(BaseModel):
    """月历中的单日格子。"""

    date: str
    day: int
    in_current_month: bool
    is_today: bool
    is_weekend: bool
    lunar_label: str
    is_festival: bool
    holiday_type: Literal["", "off", "work"] = ""
    holiday_name: str = ""
    focus_mins: int = 0
    completed_sessions: int = 0
    goal_progress: float = 0.0
    milestones: list[MilestoneOut] = Field(default_factory=list)
    reflection_count: int = 0


class CalendarMonthOut(BaseModel):
    """月历响应（固定 42 格，周一为每周第一天）。"""

    year: int
    month: int
    holiday_covered: bool
    daily_goal_mins: int
    days: list[CalendarDayOut]


class FocusSessionOut(BaseModel):
    """一条完整的专注记录（含后端反算的真实时长与关联任务/目标标题）。"""

    id: int
    task_id: int | None = None
    started_at: str
    ended_at: str | None = None
    planned_mins: int
    actual_mins: int
    completed: bool
    task_title: str = ""
    goal_title: str = ""


class CalendarDayDetailOut(BaseModel):
    """某一天的明细（`GET /api/calendar/day/{date_str}`，学习时光机）。"""

    date: str
    lunar_label: str
    is_festival: bool
    holiday_type: Literal["", "off", "work"] = ""
    holiday_name: str = ""
    total_focus_mins: int
    completed_sessions: int
    sessions: list[FocusSessionOut] = Field(default_factory=list)
    reflections: list[ReflectionOut] = Field(default_factory=list)
    milestones: list[MilestoneOut] = Field(default_factory=list)


# --------------------------------------------------------------------------------------
# 五、专注计时
# --------------------------------------------------------------------------------------

class FocusStartIn(BaseModel):
    """开始专注的请求体。"""

    planned_mins: int = Field(default=45, ge=1, le=1440)
    task_id: int | None = None


class FocusStartOut(BaseModel):
    """开始专注的响应体。"""

    id: int
    task_id: int | None = None
    started_at: str
    planned_mins: int


class FocusEndIn(BaseModel):
    """结束专注的请求体；`completed` 仅标记是否达成计划，不参与时长计算。"""

    completed: bool = True


# --------------------------------------------------------------------------------------
# 六、设置与大模型
# --------------------------------------------------------------------------------------

class UiSettingsOut(BaseModel):
    """外观偏好区块。"""

    theme: ThemeName = "warm-paper"
    accent: str = ""
    density: DensityName = "comfortable"
    font_scale: FontScaleName = "standard"
    hero_bg_mode: HeroBgMode = "auto-time"
    hero_custom_bg: str = ""
    app_bg_mode: AppBgMode = "none"
    app_bg_image: str = ""
    app_bg_gallery: list[str] = Field(default_factory=list)
    app_bg_opacity: int = APP_BG_OPACITY_DEFAULT
    app_bg_blur: int = APP_BG_BLUR_DEFAULT


class FocusSettingsOut(BaseModel):
    """专注偏好区块。"""

    daily_goal_mins: int = 90
    default_mins: int = 25


class LlmProfileOut(BaseModel):
    """模型配置（读取态：绝不返回明文 api_key）。"""

    id: str
    name: str = ""
    provider: str = ""
    base_url: str = ""
    model: str = ""
    thinking_effort: ReasoningEffortLevel = "auto"
    has_api_key: bool = False
    api_key_masked: str = ""


class LlmSettingsOut(BaseModel):
    """大模型设置区块。"""

    active_profile_id: str = ""
    profiles: list[LlmProfileOut] = Field(default_factory=list)


class SettingsOut(BaseModel):
    """`GET /api/settings` 完整聚合结构。"""

    ui: UiSettingsOut
    focus: FocusSettingsOut
    llm: LlmSettingsOut


class UiSettingsUpdate(BaseModel):
    """外观偏好局部更新（仅传需要修改的字段）。"""

    theme: ThemeName | None = None
    accent: str | None = Field(default=None, pattern=ACCENT_PATTERN)
    density: DensityName | None = None
    font_scale: FontScaleName | None = None
    hero_bg_mode: HeroBgMode | None = None
    hero_custom_bg: str | None = None
    app_bg_mode: AppBgMode | None = None
    app_bg_image: str | None = None
    app_bg_opacity: int | None = Field(
        default=None, ge=APP_BG_OPACITY_MIN, le=APP_BG_OPACITY_MAX
    )
    app_bg_blur: int | None = Field(
        default=None, ge=APP_BG_BLUR_MIN, le=APP_BG_BLUR_MAX
    )


class FocusSettingsUpdate(BaseModel):
    """专注偏好局部更新。"""

    daily_goal_mins: int | None = Field(default=None, ge=15, le=720)
    default_mins: int | None = Field(default=None, ge=5, le=180)


class LlmProfileIn(BaseModel):
    """写入态模型配置；`api_key` 为空/未传时保留原密钥。"""

    id: str = Field(min_length=1, max_length=64)
    name: str = ""
    provider: str = ""
    base_url: str = ""
    model: str = ""
    api_key: str | None = None
    thinking_effort: ReasoningEffortLevel = "auto"


class LlmSettingsUpdate(BaseModel):
    """大模型设置局部更新。"""

    active_profile_id: str | None = None
    profiles: list[LlmProfileIn] | None = None


class SettingsUpdateIn(BaseModel):
    """`PUT /api/settings` 请求体，三个区块均可选（支持局部更新）。"""

    ui: UiSettingsUpdate | None = None
    focus: FocusSettingsUpdate | None = None
    llm: LlmSettingsUpdate | None = None


class LlmHealthOut(BaseModel):
    """侧边栏四态健康灯（`GET /api/llm/health`）。"""

    status: LlmStatus = "off"
    configured: bool = False
    active_profile_name: str = ""
    active_model: str = ""
    last_ok: bool | None = None
    last_ts: str | None = None
    last_latency_ms: int | None = None
    last_error_code: str = ""
    last_model: str = ""


class LlmTestIn(BaseModel):
    """连通性测试请求体；全部可选，未传则测试当前激活配置。"""

    profile_id: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None
    provider: str | None = None


class LlmTestOut(BaseModel):
    """连通性测试响应体；失败也只返回 200 + ok=false，绝不抛 500。"""

    ok: bool
    latency_ms: int = 0
    model: str = ""
    message: str = ""
    error_code: str = ""


class HeroWallpaperUploadOut(BaseModel):
    """自定义首页学习大厅插画上传响应（`POST /api/theme/hero-wallpaper`）。"""

    url: str
    ui: UiSettingsOut


class HeroWallpaperResetOut(BaseModel):
    """恢复默认四时段插画响应（`DELETE /api/theme/hero-wallpaper`）。"""

    ui: UiSettingsOut


class AppWallpaperUploadOut(BaseModel):
    """自定义软件全局背景壁纸上传响应（`POST /api/theme/app-wallpapers`）。"""

    url: str
    ui: UiSettingsOut


class AppWallpaperStateOut(BaseModel):
    """全局背景壁纸删除或清空后的状态响应。"""

    ui: UiSettingsOut


# --------------------------------------------------------------------------------------
# 七、Phase 2 · 低 Token AI 引擎（`/api/ai/*`，严格对齐 `PHASE2_API.md` 第三节）
# --------------------------------------------------------------------------------------

AiChatRole = Literal["user", "assistant"]
AiMasteryLevel = Literal[1, 2, 3]


class AiPlanBreakdownIn(BaseModel):
    """30 秒极简拆计划请求体（`POST /api/ai/plan-breakdown`，只读不写库）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    goal_id: int | None = None
    goal_title: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=1000)
    target_date: str | None = None
    daily_mins: int = Field(default=60, ge=10, le=720)
    current_level: str = Field(default="", max_length=200)


class AiPlanTaskItemOut(BaseModel):
    """AI 拆解出的单条极简可执行微任务（尚未落盘，供前端勾删确认）。"""

    title: str
    stage_label: str = ""
    est_mins: int = Field(default=25, ge=TASK_EST_MINS_MIN, le=TASK_EST_MINS_MAX)
    day_offset: int = Field(default=0, ge=0, le=90)


class AiPlanBreakdownOut(BaseModel):
    """30 秒极简拆计划响应体。"""

    stage_summary: str
    tasks: list[AiPlanTaskItemOut] = Field(default_factory=list)
    latency_ms: int = 0
    total_tokens: int = 0


class AiFeynmanProbeIn(BaseModel):
    """费曼拷打出题请求体（`POST /api/ai/feynman/probe`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    user_note: str = Field(min_length=1, max_length=2000)
    reflection_id: int | None = None
    goal_id: int | None = None
    task_id: int | None = None


class AiFeynmanProbeOut(BaseModel):
    """费曼拷打出题响应体（严格 1~2 个切中盲区的追问）。"""

    diagnosis: str
    questions: list[str] = Field(default_factory=list)
    latency_ms: int = 0
    total_tokens: int = 0


class AiFeynmanQAPairIn(BaseModel):
    """费曼验收时的单题问答对。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    question: str = Field(min_length=1, max_length=500)
    user_answer: str = Field(default="", max_length=2000)


class AiFeynmanEvaluateIn(BaseModel):
    """费曼评估与认知卡提炼请求体（`POST /api/ai/feynman/evaluate`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    user_note: str = Field(min_length=1, max_length=2000)
    qa_pairs: list[AiFeynmanQAPairIn] = Field(min_length=1, max_length=5)
    reflection_id: int | None = None
    goal_id: int | None = None


class AiFeynmanEvaluateOut(BaseModel):
    """费曼评估与核心认知卡响应体；传 `reflection_id` 时同步回写数据库。"""

    mastery_level: AiMasteryLevel
    feedback_list: list[str] = Field(default_factory=list)
    knowledge_card: str
    gap_tip: str
    latency_ms: int = 0
    total_tokens: int = 0


class AiChatMessageIn(BaseModel):
    """伴学对话历史单条消息（前端可传完整历史，后端硬性裁剪至最近 6 条且单条 ≤ 600 字）。"""

    role: AiChatRole
    content: str = ""


class AiChatIn(BaseModel):
    """目标上下文伴学答疑请求体（`POST /api/ai/chat`）。

    T3.2a 起支持贴边伴学条 `Ctrl+V` 截图直问与五档思考强度，两者均为可选，
    不传时行为与旧版 100% 一致（纯文本、`auto` 档位零干预）。
    """

    model_config = ConfigDict(str_strip_whitespace=True)

    message: str = Field(min_length=1, max_length=4000)
    goal_id: int | None = None
    history: list[AiChatMessageIn] = Field(default_factory=list)
    image_data_url: str | None = None
    thinking_effort: ReasoningEffortLevel | None = None


class AiChatOut(BaseModel):
    """目标上下文伴学答疑响应体（含透明轻量上下文说明与技能包翻阅痕迹）。"""

    reply: str
    context_used: str
    latency_ms: int = 0
    total_tokens: int = 0
    # V2.1 · T4.1a：本次实际预加载 / AI 自主翻阅的参考文件相对路径（去重保序）
    skill_references_used: list[str] = Field(default_factory=list)
    active_command: str = ""


class AiWeeklyReviewIn(BaseModel):
    """自动复盘周报请求体（`POST /api/ai/weekly-review`）。"""

    days: int = Field(default=7, ge=3, le=30)


class AiWeeklyReviewOut(BaseModel):
    """自动复盘周报响应体（本地 0 Token 统计摘要 + 大模型提炼建议）。"""

    period_label: str
    stats_summary: dict[str, Any] = Field(default_factory=dict)
    highlights: list[str] = Field(default_factory=list)
    bottlenecks: list[str] = Field(default_factory=list)
    next_week_tips: list[str] = Field(default_factory=list)
    latency_ms: int = 0
    total_tokens: int = 0


# --------------------------------------------------------------------------------------
# 八、Phase 2 · V1.6「专 Skill 专办」技能库与目标绑定（严格对齐 PHASE2_SKILLS_API.md）
# --------------------------------------------------------------------------------------

SkillSourceType = Literal["manual", "upload", "git", "ai_generated"]

SKILL_NAME_MAX = 60
SKILL_DESC_MAX = 200
SKILL_INSTRUCTIONS_MAX = 6000
SKILL_SOURCE_REF_MAX = 300
SKILL_NEEDS_CONDENSE_CHARS = 2000
SKILL_ACTIVE_LIMIT = 2


class SkillReferenceMetaOut(BaseModel):
    """Skill 2.0 完整包内单份参考文档的元信息（只读浏览与按需翻书的白名单条目）。"""

    path: str
    title: str = ""
    hint: str = ""
    chars: int = 0


class SkillCommandSummaryOut(BaseModel):
    """完整包斜杠命令摘要（列表 / 预览只回名称与一句话用途，控制体积）。"""

    name: str
    description: str = ""


class SkillCommandDetailOut(SkillCommandSummaryOut):
    """完整包斜杠命令完整内容（Markdown 正文模板 + 关联必读参考文档）。"""

    template: str = ""
    preferred_references: list[str] = Field(default_factory=list)


class SkillCandidateOut(BaseModel):
    """多 Skill 仓库中的单个候选技能包（供前端勾选批量安装）。"""

    subpath: str = ""
    name: str
    description: str = ""
    instructions: str
    raw_char_count: int = 0
    truncated: bool = False
    needs_condense: bool = False
    is_bundle: bool = False
    bundle_token: str = ""
    reference_count: int = 0
    command_count: int = 0
    total_package_chars: int = 0
    reference_files: list[SkillReferenceMetaOut] = Field(default_factory=list)
    commands: list[SkillCommandSummaryOut] = Field(default_factory=list)
    ignored_scripts: list[str] = Field(default_factory=list)


class SkillPackageFilesOut(BaseModel):
    """完整技能包只读浏览索引（`GET /api/skills/{skill_id}/files`）。"""

    skill_id: int
    is_bundle: bool = False
    root_chars: int = 0
    total_chars: int = 0
    references: list[SkillReferenceMetaOut] = Field(default_factory=list)
    commands: list[SkillCommandDetailOut] = Field(default_factory=list)
    ignored_scripts: list[str] = Field(default_factory=list)


class SkillFileContentOut(BaseModel):
    """完整技能包单份文件正文（`GET /api/skills/{skill_id}/files/content`）。"""

    path: str
    title: str = ""
    chars: int = 0
    content: str = ""


class SkillOut(BaseModel):
    """Skill 完整输出（`GET/POST/PUT /api/skills`），字数与浓缩提示由后端实时计算。"""

    id: int
    name: str
    description: str = ""
    instructions: str
    source_type: SkillSourceType = "manual"
    source_ref: str = ""
    char_count: int = 0
    needs_condense: bool = False
    bound_goal_ids: list[int] = Field(default_factory=list)
    created_at: str = ""
    updated_at: str = ""
    # V2.1 · T4.1a 完整技能包透明字段（单文本 Skill 全部保持默认值，零破坏旧客户端）
    is_bundle: bool = False
    reference_count: int = 0
    command_count: int = 0
    total_package_chars: int = 0
    commands: list[SkillCommandSummaryOut] = Field(default_factory=list)


class SkillCreateIn(BaseModel):
    """新建 Skill 请求体；`bind_goal_id` 非空时一步创建并绑定（同事务原子校验）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=SKILL_NAME_MAX, description="技能名称，1~60 字")
    description: str = Field(default="", max_length=SKILL_DESC_MAX, description="一句话适用场景")
    instructions: str = Field(
        min_length=1, max_length=SKILL_INSTRUCTIONS_MAX, description="核心指令正文，1~6000 字"
    )
    source_type: SkillSourceType = "manual"
    source_ref: str = Field(default="", max_length=SKILL_SOURCE_REF_MAX, description="来源追溯信息")
    bind_goal_id: int | None = Field(default=None, description="可选：创建后立即绑定的学习目标 id")
    bundle_token: str = Field(
        default="",
        max_length=80,
        description="可选：完整技能包预览阶段签发的内存暂存令牌，非空时落地整包文件",
    )


class SkillUpdateIn(BaseModel):
    """Skill 局部更新（仅 `name` / `description` / `instructions` 可改）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    name: str | None = Field(default=None, min_length=1, max_length=SKILL_NAME_MAX)
    description: str | None = Field(default=None, max_length=SKILL_DESC_MAX)
    instructions: str | None = Field(default=None, min_length=1, max_length=SKILL_INSTRUCTIONS_MAX)


class SkillPreviewOut(BaseModel):
    """上传解析 / Git 拉取预览（只读不写库）；完整包额外附带参考文件与斜杠命令清单。"""

    name: str
    description: str = ""
    instructions: str
    source_type: SkillSourceType = "manual"
    source_ref: str = ""
    raw_char_count: int = 0
    truncated: bool = False
    needs_condense: bool = False
    # V2.1 · T4.1a 完整技能包预览字段
    is_bundle: bool = False
    bundle_token: str = ""
    reference_files: list[SkillReferenceMetaOut] = Field(default_factory=list)
    commands: list[SkillCommandSummaryOut] = Field(default_factory=list)
    ignored_scripts: list[str] = Field(default_factory=list)
    total_package_chars: int = 0
    discovered_skills: list[SkillCandidateOut] = Field(default_factory=list)


class SkillFetchGitIn(BaseModel):
    """粘贴 Git 命令或 GitHub 链接拉取预览请求体。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    command_or_url: str = Field(min_length=1, max_length=1000, description="Git 命令 / GitHub 链接 / 公开 md 直链")


class GoalSkillOut(BaseModel):
    """目标下已绑定的 Skill（含 `enabled` 激活态与完整 Skill 输出）。"""

    goal_id: int
    skill_id: int
    enabled: bool = True
    created_at: str = ""
    skill: SkillOut


class GoalSkillsBindIn(BaseModel):
    """原子替换目标绑定列表请求体（去重保序，最多 2 个）。"""

    skill_ids: list[int] = Field(default_factory=list, max_length=50)


class SkillDeleteOut(BaseModel):
    """删除 Skill 响应（同步解绑全部目标）。"""

    deleted: bool = True
    id: int


class GoalSkillUnbindOut(BaseModel):
    """解绑目标与 Skill 响应（绝不删除 Skill 本体）。"""

    unbound: bool = True
    goal_id: int
    skill_id: int


class AiSkillGenerateIn(BaseModel):
    """通道 ③：AI 现场定制生成目标专属 Skill 请求体（只读不写库）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    requirement: str = Field(min_length=1, max_length=500, description="一句话定制需求（1~500 字）")
    goal_id: int | None = Field(default=None, description="可选：关联学习目标 id，自动带入目标背景")
    goal_title: str = Field(default="", max_length=120, description="可选：补充目标标题")


class AiSkillCondenseIn(BaseModel):
    """通道 ③：AI 一键浓缩超长 Skill 文档请求体（只读不写库）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    raw_text: str = Field(min_length=1, max_length=20000, description="待浓缩的超长文档原文（1~20000 字）")
    name: str = Field(default="", max_length=120, description="可选：原始技能参考名称")


class AiSkillDraftOut(BaseModel):
    """AI 定制生成 / 超长浓缩统一草案响应（只读不写库，待前端预览确认后落盘）。"""

    name: str
    description: str = ""
    instructions: str
    latency_ms: int = 0
    total_tokens: int = 0


# --------------------------------------------------------------------------------------
# 九、Phase 3 · 学习舱资料库与时间戳/页码笔记（严格对齐 PHASE3_CABIN_API.md 第二节）
# --------------------------------------------------------------------------------------

ResourceType = Literal["video", "pdf", "web"]
NoteAnchorType = Literal["time", "page", "web", "general"]

RESOURCE_TITLE_MAX = 120
RESOURCE_SOURCE_MAX = 1000
RESOURCE_PURIFY_CSS_MAX = 4000
RESOURCE_NOTE_CONTENT_MAX = 3000
RESOURCE_NOTE_QUOTE_MAX = 1000
RESOURCE_NOTE_LABEL_MAX = 60


class ResourceOut(BaseModel):
    """学习资料完整输出（`GET/POST/PUT /api/resources`），含目标色标、笔记数与文件存在性。"""

    id: int
    goal_id: int | None = None
    goal_title: str = ""
    goal_color: str = ""
    resource_type: ResourceType
    title: str
    source_path: str
    subtitle_path: str = ""
    progress_value: float = 0
    total_value: float = 0
    purify_css: str = ""
    file_exists: bool = True
    has_subtitle: bool = False
    note_count: int = 0
    last_opened_at: str | None = None
    created_at: str = ""
    updated_at: str = ""


class ResourceCreateIn(BaseModel):
    """登记学习资料请求体；`title` 为空时由后端按文件名 / 网页域名自动补全。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    resource_type: ResourceType
    source_path: str = Field(
        min_length=1, max_length=RESOURCE_SOURCE_MAX, description="本地文件绝对路径或 http(s) 网页地址"
    )
    title: str = Field(default="", max_length=RESOURCE_TITLE_MAX, description="展示名称，空时自动推导")
    goal_id: int | None = Field(default=None, description="可选关联学习目标 id")
    subtitle_path: str = Field(default="", max_length=RESOURCE_SOURCE_MAX, description="仅视频：外挂字幕路径")
    purify_css: str = Field(default="", max_length=RESOURCE_PURIFY_CSS_MAX, description="仅网页：净化 CSS 规则")


class ResourceUpdateIn(BaseModel):
    """资料局部更新；`goal_id` 传 null 解绑目标，`subtitle_path` 传空串清除外挂字幕。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    title: str | None = Field(default=None, min_length=1, max_length=RESOURCE_TITLE_MAX)
    goal_id: int | None = None
    source_path: str | None = Field(default=None, min_length=1, max_length=RESOURCE_SOURCE_MAX)
    subtitle_path: str | None = Field(default=None, max_length=RESOURCE_SOURCE_MAX)
    purify_css: str | None = Field(default=None, max_length=RESOURCE_PURIFY_CSS_MAX)
    progress_value: float | None = Field(default=None, ge=0)
    total_value: float | None = Field(default=None, ge=0)
    touch_opened: bool = False


class ResourceProgressIn(BaseModel):
    """断点保存请求体（高频轻量，只改进度与总时长/总页数）。"""

    progress_value: float = Field(ge=0, description="video 为秒数，pdf 为当前页")
    total_value: float | None = Field(default=None, ge=0, description="可选：视频实际时长或 PDF 总页数")


class ResourceDeleteOut(BaseModel):
    """删除资料响应（只删数据库书签与笔记，绝不删磁盘原文件）。"""

    deleted: bool = True
    id: int


class ResourceContextSegmentOut(BaseModel):
    """单条字幕片段（供助教引用与一键摘录原文）。"""

    start: float
    end: float
    label: str
    text: str


class ResourceContextOut(BaseModel):
    """0 Token 上下文抽取结果（字幕时间窗或 PDF 逐页文本）。"""

    resource_id: int
    resource_type: ResourceType
    at: float
    has_text: bool = False
    is_scanned_hint: bool = False
    source_label: str = ""
    page: int | None = None
    total_pages: int | None = None
    text: str = ""
    segments: list[ResourceContextSegmentOut] = Field(default_factory=list)


class ResourceNoteOut(BaseModel):
    """时间戳 / 页码笔记输出。"""

    id: int
    resource_id: int
    goal_id: int | None = None
    anchor_type: NoteAnchorType = "time"
    anchor_value: float = 0
    anchor_label: str = ""
    content: str
    quote_text: str = ""
    created_at: str = ""
    updated_at: str = ""


class ResourceNoteCreateIn(BaseModel):
    """新建资料笔记请求体；`anchor_type` 为空时按资料类型自动推导。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    content: str = Field(min_length=1, max_length=RESOURCE_NOTE_CONTENT_MAX)
    anchor_type: NoteAnchorType | None = None
    anchor_value: float = Field(default=0, ge=0)
    anchor_label: str = Field(default="", max_length=RESOURCE_NOTE_LABEL_MAX)
    quote_text: str = Field(default="", max_length=RESOURCE_NOTE_QUOTE_MAX)


class ResourceNoteUpdateIn(BaseModel):
    """笔记局部更新；`anchor_value` 变动且未显式给标签时后端自动重新格式化。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    content: str | None = Field(default=None, min_length=1, max_length=RESOURCE_NOTE_CONTENT_MAX)
    anchor_value: float | None = Field(default=None, ge=0)
    anchor_label: str | None = Field(default=None, max_length=RESOURCE_NOTE_LABEL_MAX)
    quote_text: str | None = Field(default=None, max_length=RESOURCE_NOTE_QUOTE_MAX)


class ResourceNoteDeleteOut(BaseModel):
    """删除资料笔记响应。"""

    deleted: bool = True
    id: int


# --------------------------------------------------------------------------------------
# 九（续）、Phase 3 · T3.2a 网页净化规则预设库与域名自定义覆盖（严格对齐 PHASE3_WEB_DOCK_API.md 第二节）
# --------------------------------------------------------------------------------------

PURIFY_DOMAIN_CSS_MAX = 4000
PURIFY_DOMAIN_MAX_RULES = 50
PURIFY_DOMAIN_PATTERN = r"^[a-z0-9.-]{1,120}$"


class PurifyPresetItemOut(BaseModel):
    """单条净化预设（内置 7 套精选规则，域名被自定义覆盖时 `css` 返回覆盖后的规则）。"""

    domain: str
    name: str
    description: str = ""
    css: str = ""
    is_builtin: bool = True
    has_custom_override: bool = False


class PurifyPresetsOut(BaseModel):
    """净化预设库响应（`GET /api/resources/purify-presets`）。"""

    presets: list[PurifyPresetItemOut] = Field(default_factory=list)
    custom_rules: dict[str, str] = Field(default_factory=dict)


class PurifyDomainRuleIn(BaseModel):
    """保存 / 清除域名自定义净化规则请求体（`css` 为空串表示恢复内置预设）。"""

    css: str = Field(default="", max_length=PURIFY_DOMAIN_CSS_MAX)


class PurifyDomainRuleOut(BaseModel):
    """域名自定义净化规则保存结果。"""

    domain: str
    css: str = ""
    is_custom: bool = False


# --------------------------------------------------------------------------------------
# 十、Phase 3 · 多模态低 Token 学习舱助教（严格对齐 PHASE3_CABIN_API.md 第三节）
# --------------------------------------------------------------------------------------

AiCabinMode = Literal["text", "frame", "crop", "storyboard"]
AiCabinSummarizeMode = Literal["video_single", "video_chunks", "video_transcript", "pdf_range"]

CABIN_QUESTION_MAX = 2000
CABIN_EXTRA_CONTEXT_MAX = 1200
CABIN_IMAGE_DATA_URL_MAX = 1_500_000
CABIN_STORYBOARD_CELLS_MAX = 12
CABIN_SUMMARY_SPAN_MAX = 80
CABIN_SUMMARY_MAX_WINDOWS = 6


class AiStoryboardCellIn(BaseModel):
    """分镜拼图单格编号与时间戳映射（仅 `storyboard` 模式使用）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    index: int = Field(ge=1, le=99)
    timestamp: float = Field(ge=0)
    label: str = Field(default="", max_length=32)


class AiCabinAskIn(BaseModel):
    """学习舱低 Token 多模态视觉助教请求体（`POST /api/ai/cabin-ask`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    resource_id: int = Field(ge=1)
    question: str = Field(min_length=1, max_length=CABIN_QUESTION_MAX)
    mode: AiCabinMode = "text"
    anchor_value: float = Field(default=0, ge=0)
    image_data_url: str | None = None
    cell_manifest: list[AiStoryboardCellIn] = Field(default_factory=list)
    extra_context: str = Field(default="")
    history: list[AiChatMessageIn] = Field(default_factory=list)
    handout_resource_id: int | None = Field(default=None, ge=1)
    handout_page: int | None = Field(default=None, ge=1)
    thinking_effort: ReasoningEffortLevel | None = None


class AiCabinAskOut(BaseModel):
    """学习舱多模态视觉助教响应体（含透明上下文、模式、真实耗时与 Token）。"""

    reply: str
    context_used: str
    mode: AiCabinMode
    latency_ms: int = 0
    total_tokens: int = 0


# --------------------------------------------------------------------------------------
# 十一、Phase 3 · T3.1c 配套 PDF 讲义绑定、PDF 区间抽取与全篇课程总结流水线
# --------------------------------------------------------------------------------------


class ResourceHandoutOut(BaseModel):
    """视频配套 PDF 讲义绑定查询/更新响应（`GET/PUT /api/resources/{id}/handout`）。"""

    resource_id: int
    handout_id: int | None = None
    handout: ResourceOut | None = None


class ResourceHandoutBindIn(BaseModel):
    """视频绑定/解绑配套 PDF 讲义请求体（`handout_id=None` 表示解绑）。"""

    handout_id: int | None = Field(default=None, ge=1)


class ResourceSummaryCacheOut(BaseModel):
    """单条资料的全篇课程总结本地持久化缓存对象。"""

    resource_id: int
    summary_markdown: str
    span_label: str = ""
    mode_label: str = ""
    context_used: str = ""
    total_tokens: int = 0
    latency_ms: int = 0
    updated_at: str = ""


class ResourceSummaryDeleteOut(BaseModel):
    """清空单条资料全篇总结本地缓存响应。"""

    deleted: bool = True
    resource_id: int


class PdfPagesTextOut(BaseModel):
    """PDF 区间 0 Token 文本抽取响应（单次最多 30 页、总字数 ≤ 6000 字）。"""

    resource_id: int
    start_page: int
    end_page: int
    total_pages: int = 0
    extracted_pages: int = 0
    scanned_pages: list[int] = Field(default_factory=list)
    has_text: bool = False
    source_label: str = ""
    text: str = ""


class AiCabinSummarizeChunkIn(BaseModel):
    """长视频单段分窗提炼请求体（`POST /api/ai/cabin-summarize-chunk`，只读不写库）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    resource_id: int = Field(ge=1)
    window_index: int = Field(ge=1, le=CABIN_SUMMARY_MAX_WINDOWS)
    total_windows: int = Field(ge=1, le=CABIN_SUMMARY_MAX_WINDOWS)
    start_sec: float = Field(ge=0)
    end_sec: float = Field(ge=0)
    image_data_url: str | None = None
    cell_manifest: list[AiStoryboardCellIn] = Field(default_factory=list)
    handout_resource_id: int | None = Field(default=None, ge=1)
    handout_page: int | None = Field(default=None, ge=1)
    include_handout: bool = False
    thinking_effort: ReasoningEffortLevel | None = None


class AiCabinSummarizeChunkOut(BaseModel):
    """长视频单段分窗提炼响应体。"""

    window_index: int
    span_label: str
    chunk_summary: str
    latency_ms: int = 0
    total_tokens: int = 0


class AiCabinSummarizeFullIn(BaseModel):
    """全篇课程总结最终汇总 / 短视频一步总结 / PDF 章节总结请求体（`POST /api/ai/cabin-summarize-full`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    resource_id: int = Field(ge=1)
    span_label: str = Field(default="全片", max_length=CABIN_SUMMARY_SPAN_MAX)
    mode: AiCabinSummarizeMode = "video_single"
    image_data_url: str | None = None
    extra_images: list[str] = Field(default_factory=list, max_length=2)
    cell_manifest: list[AiStoryboardCellIn] = Field(default_factory=list)
    start_sec: float | None = Field(default=None, ge=0)
    end_sec: float | None = Field(default=None, ge=0)
    chunk_summaries: list[str] = Field(default_factory=list)
    start_page: int | None = Field(default=None, ge=1)
    end_page: int | None = Field(default=None, ge=1)
    handout_resource_id: int | None = Field(default=None, ge=1)
    handout_page: int | None = Field(default=None, ge=1)
    include_handout: bool = False
    prior_tokens: int = Field(default=0, ge=0)
    prior_latency_ms: int = Field(default=0, ge=0)
    thinking_effort: ReasoningEffortLevel | None = None


# --------------------------------------------------------------------------------------
# 十二、Phase 3 · T3.1d 选装离线听课引擎（SenseVoice 230MB）与单视频流式转写
# --------------------------------------------------------------------------------------

AsrStage = Literal["idle", "installing_packages", "downloading_model", "ready", "failed", "cancelled"]
TranscribeStatus = Literal["idle", "running", "done", "failed", "cancelled"]


class AsrInstallIn(BaseModel):
    """一键安装离线听课引擎请求体（默认仅支持 `sensevoice-small`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    model_name: str = Field(default="sensevoice-small", max_length=60)


class AsrEngineStatusOut(BaseModel):
    """离线听课引擎状态（`GET /api/asr/status`，绝不返回本机绝对用户名路径）。"""

    engine_name: str = "SenseVoice-Small (ONNX int8)"
    packages_installed: bool = False
    model_ready: bool = False
    ready: bool = False
    installing: bool = False
    stage: AsrStage = "idle"
    progress_pct: int = 0
    downloaded_mb: float = 0.0
    total_mb: float = 230.17
    model_name: str = "sensevoice-small"
    model_size_mb: float = 0.0
    install_dir: str = "data/models/asr/sensevoice-small"
    log_tail: list[str] = Field(default_factory=list)
    error: str = ""


class AsrModelDeleteOut(BaseModel):
    """卸载本地语音模型响应。"""

    deleted: bool = True
    freed_mb: float = 0.0


class ResourceTranscribeIn(BaseModel):
    """单视频离线转写请求体（`language="auto"` 自动兼容中英混讲课程）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    language: AsrLanguage = "auto"
    force: bool = False


class TranscribeJobOut(BaseModel):
    """单视频离线转写任务状态（`POST/GET /api/resources/{id}/transcribe*`）。"""

    resource_id: int
    status: TranscribeStatus = "idle"
    progress_pct: int = 0
    current_sec: float = 0.0
    total_sec: float = 0.0
    segment_count: int = 0
    reused_existing: bool = False
    subtitle_path: str = ""
    error: str = ""


# --------------------------------------------------------------------------------------
# 十三、Phase 3 · T3.2c WASAPI 系统声音实时听课与下课一键复盘
# --------------------------------------------------------------------------------------

LIVE_SUMMARY_NOTES_MAX = 1500


class LiveAsrSegmentOut(BaseModel):
    """实时听写的单条滚动字幕（`MM:SS` 标签由后端统一格式化）。"""

    start: float = 0.0
    end: float = 0.0
    label: str = ""
    text: str = ""


class LiveAsrStatusOut(BaseModel):
    """WASAPI 实时听课状态（`GET /api/asr/live/status`，绝不返回本机绝对路径）。"""

    audio_pkg_installed: bool = False
    asr_engine_ready: bool = False
    ready: bool = False
    installing_audio: bool = False
    recording: bool = False
    language: AsrLanguage = "auto"
    device_name: str = ""
    elapsed_sec: float = 0.0
    segment_count: int = 0
    transcript_chars: int = 0
    recent_segments: list[LiveAsrSegmentOut] = Field(default_factory=list)
    error: str = ""


class LiveAsrStartIn(BaseModel):
    """开启实时听课请求体（`clear_previous=true` 时先清空上一节残留缓冲）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    language: AsrLanguage = "auto"
    clear_previous: bool = False


class AiLiveSummarizeIn(BaseModel):
    """实时听课下课一键复盘总结请求体（`POST /api/ai/live-summarize`）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    title: str = Field(default="", max_length=RESOURCE_TITLE_MAX, description="可选：本次课程标题")
    goal_id: int | None = Field(default=None, description="可选：关联学习目标，自动注入专属 Skill")
    extra_images: list[str] = Field(
        default_factory=list, max_length=2, description="最多 2 张上课途中随手抓的板书 / 题目图"
    )
    extra_notes: str = Field(
        default="", max_length=LIVE_SUMMARY_NOTES_MAX, description="可选补充要点（≤ 1500 字）"
    )
    thinking_effort: ReasoningEffortLevel | None = None


class AiLiveSummarizeOut(BaseModel):
    """实时听课复盘讲义响应体（四段学霸讲义 + 透明上下文与真实 Token）。"""

    summary_markdown: str
    segment_count: int = 0
    elapsed_sec: float = 0.0
    context_used: str = ""
    latency_ms: int = 0
    total_tokens: int = 0


# --------------------------------------------------------------------------------------
# 十四、Phase 3 · T3.3a 开源 MOD 插件生态（零 L3 改表 / 纯 Web 静态资产沙箱）
# --------------------------------------------------------------------------------------

# SDK v1.1 唯一允许的 8 个权限标识（未知权限必须判为清单校验失败，严禁静默忽略）
PluginPermission = Literal[
    "theme",
    "storage",
    "read:goals",
    "read:reflections",
    "read:notes",
    "write:toast",
    "clipboard:write",
    "ai:flashcards",
]


class PluginInfoOut(BaseModel):
    """单个 MOD 的展示与运行信息（`GET /api/plugins` 条目 / 单条详情 / 启停回包）。"""

    id: str
    name: str
    version: str = ""
    description: str = ""
    author: str = ""
    entry: str = "index.html"
    icon: str = "puzzle"
    permissions: list[str] = Field(default_factory=list)
    min_app_version: str = ""
    enabled: bool = False
    valid: bool = True
    error: str = ""
    is_bundled_sample: bool = False
    entry_url: str = ""
    file_count: int = 0
    size_kb: float = 0.0


class BundledSampleOut(BaseModel):
    """随开源仓库分发的内置官方示例 MOD（未安装也可展示一键安装引导）。"""

    id: str
    name: str
    version: str
    description: str
    author: str
    icon: str
    permissions: list[str]
    installed: bool = False


class PluginListOut(BaseModel):
    """MOD 列表响应（对外只暴露 `data/plugins` 相对标签，绝不返回本机绝对路径）。"""

    plugins_dir_label: str = "data/plugins"
    plugins: list[PluginInfoOut] = Field(default_factory=list)
    bundled_samples: list[BundledSampleOut] = Field(default_factory=list)


class PluginInstallSampleIn(BaseModel):
    """一键安装内置官方示例 MOD 请求体。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    sample_id: str = Field(default="official-flashcards", min_length=2, max_length=48)
    enable: bool = True
    overwrite: bool = False


class PluginEnabledIn(BaseModel):
    """MOD 启停请求体。"""

    enabled: bool


class PluginDeleteOut(BaseModel):
    """卸载 MOD 响应（是否同步清空隔离存储）。"""

    deleted: bool = True
    id: str
    cleared_storage: bool = False


class PluginStorageOut(BaseModel):
    """单 MOD 隔离 KV 存储响应（JSON 对象，SDK v1.1 上限 2 MB）。"""

    mod_id: str
    data: dict[str, Any] = Field(default_factory=dict)
    size_bytes: int = 0


class PluginStorageUpdateIn(BaseModel):
    """单 MOD 隔离 KV 存储写入请求体。"""

    data: dict[str, Any] = Field(default_factory=dict)


# --------------------------------------------------------------------------------------
# 十五、Phase 3 · T3.3c 结构化 AI 拆卡（SDK v1.1 `ai:flashcards` 权限对应端点）
# --------------------------------------------------------------------------------------

FlashcardStyle = Literal["mixed", "qa", "choice"]
FlashcardType = Literal["qa", "choice"]

AI_FLASHCARD_SOURCE_MIN = 10
AI_FLASHCARD_SOURCE_MAX = 10000
AI_FLASHCARD_DECK_NAME_MAX = 60
AI_FLASHCARD_MAX_CARDS_MIN = 3
AI_FLASHCARD_MAX_CARDS_MAX = 30


class AiFlashcardsGenerateIn(BaseModel):
    """结构化 AI 拆卡请求体（`POST /api/ai/generate-flashcards`，只读不写库）。"""

    model_config = ConfigDict(str_strip_whitespace=True)

    source_text: str = Field(
        ...,
        min_length=AI_FLASHCARD_SOURCE_MIN,
        max_length=AI_FLASHCARD_SOURCE_MAX,
        description="待拆解的原始讲义 / 笔记正文（10~10000 字）",
    )
    deck_name: str = Field(default="", max_length=AI_FLASHCARD_DECK_NAME_MAX, description="可选：目标卡组名称")
    card_style: FlashcardStyle = "mixed"
    max_cards: int = Field(default=12, ge=AI_FLASHCARD_MAX_CARDS_MIN, le=AI_FLASHCARD_MAX_CARDS_MAX)
    goal_id: int | None = None
    thinking_effort: ReasoningEffortLevel | None = None


class GeneratedFlashcardItem(BaseModel):
    """单张原子闪卡（`choice` 卡携带 2~4 个选项与正确下标，`qa` 卡两项为空）。"""

    type: FlashcardType = "qa"
    front: str
    back: str
    options: list[str] = Field(default_factory=list)
    answer_index: int | None = None
    hint: str = ""
    tag: str = ""


class AiFlashcardsGenerateOut(BaseModel):
    """结构化 AI 拆卡响应体（原子短卡列表 + 真实 Token 与耗时）。"""

    cards: list[GeneratedFlashcardItem]
    total_tokens: int = 0
    latency_ms: int = 0



