/**
 * 统一 HTTP API 客户端与通俗中文错误处理封装（Phase 1 + Phase 2 完整对齐）。
 *
 * - 统一管理请求超时、JSON 序列化及响应解析（`/api/ai/*` 客户端超时为 35000ms，严防早于后端 30s 超时截断中文提示）；
 * - 非 2xx 错误优先提取后端返回的中文 `detail` 字段；
 * - 网络中断、本地后端未启动或超时时自动转为友好中文提示，严禁裸抛英文堆栈。
 */

import type {
  AiCabinAskIn,
  AiCabinAskOut,
  AiCabinSummarizeChunkIn,
  AiCabinSummarizeChunkOut,
  AiCabinSummarizeFullIn,
  AiChatIn,
  AiChatOut,
  AiFeynmanEvaluateIn,
  AiFeynmanEvaluateOut,
  AiFeynmanProbeIn,
  AiFeynmanProbeOut,
  AiFlashcardsGenerateIn,
  AiFlashcardsGenerateOut,
  AiLiveSummarizeIn,
  AiLiveSummarizeOut,
  AiPlanBreakdownIn,
  AiPlanBreakdownOut,
  AiSkillCondenseIn,
  AiSkillDraftOut,
  AiSkillGenerateIn,
  AiWeeklyReviewIn,
  AiWeeklyReviewOut,
  AppWallpaperStateOut,
  AppWallpaperUploadOut,
  AsrEngineStatusOut,
  AsrInstallIn,
  AsrModelDeleteOut,
  BrandOut,
  CalendarDayDetailOut,
  CalendarMonthOut,
  FocusEndIn,
  FocusSessionOut,
  FocusStartIn,
  FocusStartOut,
  GoalCreateIn,
  GoalDeleteOut,
  GoalOut,
  GoalSkillOut,
  GoalSkillsBindIn,
  GoalSkillUnbindOut,
  GoalStatusFilter,
  GoalUpdateIn,
  HealthOut,
  HeroWallpaperResetOut,
  HeroWallpaperUploadOut,
  HomeSummaryOut,
  LiveAsrStartIn,
  LiveAsrStatusOut,
  LlmHealthOut,
  LlmTestIn,
  LlmTestOut,
  PdfPagesTextOut,
  PluginDeleteOut,
  PluginEnabledIn,
  PluginInfoOut,
  PluginInstallSampleIn,
  PluginListOut,
  PluginStorageOut,
  PluginStorageUpdateIn,
  PurifyDomainRuleIn,
  PurifyDomainRuleOut,
  PurifyPresetsOut,
  ReflectionCreateIn,
  ReflectionDeleteOut,
  ReflectionOut,
  ReflectionUpdateIn,
  ResourceContextOut,
  ResourceCreateIn,
  ResourceDeleteOut,
  ResourceHandoutBindIn,
  ResourceHandoutOut,
  ResourceNoteCreateIn,
  ResourceNoteDeleteOut,
  ResourceNoteOut,
  ResourceNoteUpdateIn,
  ResourceOut,
  ResourceProgressIn,
  ResourceSummaryCacheOut,
  ResourceSummaryDeleteOut,
  ResourceTranscribeIn,
  ResourceType,
  ResourceUpdateIn,
  SettingsOut,
  SettingsUpdateIn,
  SkillCreateIn,
  SkillDeleteOut,
  SkillFetchGitIn,
  SkillFileContentOut,
  SkillOut,
  SkillPackageFilesOut,
  SkillPreviewOut,
  SkillUpdateIn,
  TaskBatchCreateIn,
  TaskCreateIn,
  TaskDeleteOut,
  TaskOut,
  TaskStatusFilter,
  TaskUpdateIn,
  TodayTasksOut,
  TranscribeJobOut,
} from '@/types/api';

const DEFAULT_TIMEOUT_MS = 12000;
const LLM_TEST_TIMEOUT_MS = 20000;
const WALLPAPER_UPLOAD_TIMEOUT_MS = 20000;
/** Skill 上传解析与 GitHub 整包归档拉取超时（大仓库含图片资源直连可能需 40~90s，留足 120s 避免误杀）。 */
const SKILL_IMPORT_TIMEOUT_MS = 120000;
/** `/api/ai/*` 客户端超时高于后端 `max` 极致思考 120s 硬超时，避免前端提前掐断。 */
const AI_REQUEST_TIMEOUT_MS = 135000;
/** 社区 `.zip` MOD 包上传解压与清单校验超时。 */
const PLUGIN_ZIP_IMPORT_TIMEOUT_MS = 25000;

/** 统一业务与网络错误类，始终携带可直接展示给用户的通俗中文消息。 */
export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly isNetworkError: boolean;

  constructor(status: number, detail: string, isNetworkError = false) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.isNetworkError = isNetworkError;
  }
}

interface RequestOptions extends RequestInit {
  timeoutMs?: number;
}

/** 根据 HTTP 状态码提供兜底通俗中文说明。 */
function fallbackMessageByStatus(status: number): string {
  switch (status) {
    case 400:
      return '请求参数有误，请检查填写内容后重试';
    case 404:
      return '未找到对应的数据或记录';
    case 422:
      return '提交的数据格式不符合要求，请检查后重试';
    case 429:
      return '请求频率较高或模型额度受限，请稍后重试';
    case 502:
    case 503:
    case 504:
      return '服务暂时响应较慢或不可用，请稍后重试';
    default:
      return status >= 500
        ? '本地服务处理异常，请稍后重试'
        : '操作未能完成，请稍后重试';
  }
}

/** 从后端 JSON 错误体中尽可能提取友好的中文说明。 */
function extractChineseDetail(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const rawDetail = (body as { detail?: unknown }).detail;
    if (typeof rawDetail === 'string' && rawDetail.trim().length > 0) {
      return rawDetail.trim();
    }
    if (Array.isArray(rawDetail) && rawDetail.length > 0) {
      const first = rawDetail[0] as { msg?: unknown } | undefined;
      if (first && typeof first.msg === 'string' && /[\u4e00-\u9fa5]/.test(first.msg)) {
        return first.msg;
      }
      return '提交的数据格式或取值范围不符合要求，请检查后重试';
    }
  }
  return fallbackMessageByStatus(status);
}

/** 将任意捕获到的异常规整为面向用户的中文错误文案。 */
export function getFriendlyErrorMessage(
  error: unknown,
  fallback = '操作暂时未能完成，请稍后重试',
): string {
  if (error instanceof ApiError) {
    return error.detail;
  }
  if (error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message)) {
    return error.message;
  }
  return fallback;
}

/** 底层统一 fetch 封装（支持超时控制与外部 AbortSignal 主动中断）。 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, headers, signal: externalSignal, ...rest } = options;
  const controller = new AbortController();
  let abortedByCaller = false;

  const onExternalAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new DOMException('已取消请求', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timerId = window.setTimeout(() => controller.abort(), timeoutMs);

  const mergedHeaders = new Headers(headers);
  if (
    rest.body !== undefined &&
    !(rest.body instanceof FormData) &&
    !mergedHeaders.has('Content-Type')
  ) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  if (!mergedHeaders.has('Accept')) {
    mergedHeaders.set('Accept', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...rest,
      headers: mergedHeaders,
      signal: controller.signal,
    });
  } catch (err) {
    window.clearTimeout(timerId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (abortedByCaller) {
      throw new DOMException('已取消请求', 'AbortError');
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(0, '请求响应超时，请稍后重试', true);
    }
    throw new ApiError(0, '无法连接本地学习服务，请确认后端已启动后重试', true);
  } finally {
    window.clearTimeout(timerId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }

  let parsedBody: unknown = null;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    const detail = extractChineseDetail(parsedBody, response.status);
    throw new ApiError(response.status, detail, false);
  }

  return parsedBody as T;
}

/** Phase 1 与 Phase 2 全部后端接口的强类型客户端方法。 */
export const api = {
  // ---------------- 一、品牌、健康检查、首页汇总与日历 ----------------

  /** 获取品牌配置真源（标题、名称、标语、版本号）。 */
  getBrand(): Promise<BrandOut> {
    return request<BrandOut>('/api/brand');
  },

  /** 获取服务与数据库健康状态。 */
  getHealth(): Promise<HealthOut> {
    return request<HealthOut>('/api/health');
  },

  /** 获取首页实时汇总、未结束专注会话、下一个里程碑与今日焦点队列。 */
  getHomeSummary(): Promise<HomeSummaryOut> {
    return request<HomeSummaryOut>('/api/home/summary');
  },

  /** 获取指定年月的 42 格学习月历。 */
  getCalendarMonth(year: number, month: number): Promise<CalendarMonthOut> {
    const params = new URLSearchParams({
      year: String(year),
      month: String(month),
    });
    return request<CalendarMonthOut>(`/api/calendar/month?${params.toString()}`);
  },

  /** 获取某一天的专注记录、收工小结与里程碑明细（dateStr 格式 YYYY-MM-DD）。 */
  getCalendarDay(dateStr: string): Promise<CalendarDayDetailOut> {
    return request<CalendarDayDetailOut>(`/api/calendar/day/${encodeURIComponent(dateStr)}`);
  },

  // ---------------- 二、专注计时 ----------------

  /** 开启一段新的沉浸专注会话（可选绑定微行动 task_id）。 */
  startFocus(payload: FocusStartIn = {}): Promise<FocusStartOut> {
    return request<FocusStartOut>('/api/focus/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 结束专注会话，由后端根据本地时间戳权威反算真实专注时长。 */
  endFocus(sessionId: number, payload: FocusEndIn = { completed: true }): Promise<FocusSessionOut> {
    return request<FocusSessionOut>(`/api/focus/${sessionId}/end`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // ---------------- 三、学习目标（`/api/goals`） ----------------

  /** 按状态获取学习目标列表（含任务完成进度、累计专注与剩余天数）。 */
  getGoals(status: GoalStatusFilter = 'active'): Promise<GoalOut[]> {
    const params = new URLSearchParams({ status });
    return request<GoalOut[]>(`/api/goals?${params.toString()}`);
  },

  /** 新建学习目标。 */
  createGoal(payload: GoalCreateIn): Promise<GoalOut> {
    return request<GoalOut>('/api/goals', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 局部更新学习目标；`target_date` 传 `""` 清空截止日。 */
  updateGoal(goalId: number, payload: GoalUpdateIn): Promise<GoalOut> {
    return request<GoalOut>(`/api/goals/${goalId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除学习目标及下属行动项（历史专注记录与认知卡完整保留）。 */
  deleteGoal(goalId: number): Promise<GoalDeleteOut> {
    return request<GoalDeleteOut>(`/api/goals/${goalId}`, {
      method: 'DELETE',
    });
  },

  // ---------------- 四、极简行动项与今日限流队列（`/api/tasks`） ----------------

  /** 查询行动项列表；不传 `goal_id` 时返回全部任务（含独立临时微任务）。 */
  getTasks(options: { goalId?: number; status?: TaskStatusFilter } = {}): Promise<TaskOut[]> {
    const params = new URLSearchParams();
    if (typeof options.goalId === 'number') {
      params.set('goal_id', String(options.goalId));
    }
    if (options.status) {
      params.set('status', options.status);
    }
    const query = params.toString();
    return request<TaskOut[]>(query ? `/api/tasks?${query}` : '/api/tasks');
  },

  /** 获取零耗能「今日最多 N 件事」焦点队列。 */
  getTodayTasks(limit = 3): Promise<TodayTasksOut> {
    const params = new URLSearchParams({ limit: String(limit) });
    return request<TodayTasksOut>(`/api/tasks/today?${params.toString()}`);
  },

  /** 新建单条微行动。 */
  createTask(payload: TaskCreateIn): Promise<TaskOut> {
    return request<TaskOut>('/api/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 批量原子落盘 1~50 条行动项（供 AI 30 秒计划勾删后一键采纳）。 */
  batchCreateTasks(payload: TaskBatchCreateIn): Promise<TaskOut[]> {
    return request<TaskOut[]>('/api/tasks/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 局部更新行动项；状态切为 done 自动记录完成时间，切回 todo 自动清空。 */
  updateTask(taskId: number, payload: TaskUpdateIn): Promise<TaskOut> {
    return request<TaskOut>(`/api/tasks/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除单条行动项（历史专注记录与认知卡仅置空外键，完整保留）。 */
  deleteTask(taskId: number): Promise<TaskDeleteOut> {
    return request<TaskDeleteOut>(`/api/tasks/${taskId}`, {
      method: 'DELETE',
    });
  },

  // ---------------- 五、收工 10 秒小结与认知卡（`/api/reflections`） ----------------

  /** 查询收工小结与费曼认知卡列表。 */
  getReflections(
    options: { goalId?: number; date?: string; limit?: number } = {},
  ): Promise<ReflectionOut[]> {
    const params = new URLSearchParams();
    if (typeof options.goalId === 'number') {
      params.set('goal_id', String(options.goalId));
    }
    if (options.date) {
      params.set('date', options.date);
    }
    if (typeof options.limit === 'number') {
      params.set('limit', String(options.limit));
    }
    const query = params.toString();
    return request<ReflectionOut[]>(query ? `/api/reflections?${query}` : '/api/reflections');
  },

  /** 新建收工 10 秒小结。 */
  createReflection(payload: ReflectionCreateIn): Promise<ReflectionOut> {
    return request<ReflectionOut>('/api/reflections', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 局部更新收工小结与认知卡。 */
  updateReflection(reflectionId: number, payload: ReflectionUpdateIn): Promise<ReflectionOut> {
    return request<ReflectionOut>(`/api/reflections/${reflectionId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除收工小结。 */
  deleteReflection(reflectionId: number): Promise<ReflectionDeleteOut> {
    return request<ReflectionDeleteOut>(`/api/reflections/${reflectionId}`, {
      method: 'DELETE',
    });
  },

  // ---------------- 六、低 Token AI 引擎（`/api/ai/*`，35s 超时保护） ----------------

  /** AI 30 秒极简拆计划（严格只读不写库，返回待勾删行动清单）。 */
  aiPlanBreakdown(payload: AiPlanBreakdownIn): Promise<AiPlanBreakdownOut> {
    return request<AiPlanBreakdownOut>('/api/ai/plan-breakdown', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** AI 费曼拷打出题（基于 10 秒心得精准追问 1~2 题）。 */
  aiFeynmanProbe(payload: AiFeynmanProbeIn): Promise<AiFeynmanProbeOut> {
    return request<AiFeynmanProbeOut>('/api/ai/feynman/probe', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** AI 费曼评估与核心认知卡提炼（传 reflection_id 时自动回写数据库）。 */
  aiFeynmanEvaluate(payload: AiFeynmanEvaluateIn): Promise<AiFeynmanEvaluateOut> {
    return request<AiFeynmanEvaluateOut>('/api/ai/feynman/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** 目标上下文伴学答疑。 */
  aiChat(payload: AiChatIn): Promise<AiChatOut> {
    return request<AiChatOut>('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** 基于最近 N 天真实学习数据的自动复盘周报。 */
  aiWeeklyReview(payload: AiWeeklyReviewIn = {}): Promise<AiWeeklyReviewOut> {
    return request<AiWeeklyReviewOut>('/api/ai/weekly-review', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** 通道 ③：AI 现场定制生成目标专属 Skill 草案（只读不写库）。 */
  aiGenerateSkill(payload: AiSkillGenerateIn): Promise<AiSkillDraftOut> {
    return request<AiSkillDraftOut>('/api/ai/skills/generate', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  /** 通道 ③：AI 一键浓缩超长 Skill 文档至 1500 字内（只读不写库）。 */
  aiCondenseSkill(payload: AiSkillCondenseIn): Promise<AiSkillDraftOut> {
    return request<AiSkillDraftOut>('/api/ai/skills/condense', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  // ---------------- 六（续）、V1.6「专 Skill 专办」技能库与目标绑定 ----------------

  /** 获取本地技能库全部 Skill（按更新时间倒序）。 */
  getSkills(): Promise<SkillOut[]> {
    return request<SkillOut[]>('/api/skills');
  },

  /** 新建 Skill（传入 `bind_goal_id` 时同事务校验并一步绑定目标）。 */
  createSkill(payload: SkillCreateIn): Promise<SkillOut> {
    return request<SkillOut>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 局部更新 Skill（名称、适用场景、核心指令）。 */
  updateSkill(skillId: number, payload: SkillUpdateIn): Promise<SkillOut> {
    return request<SkillOut>(`/api/skills/${skillId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除 Skill 本体并同步清理所有目标绑定关系。 */
  deleteSkill(skillId: number): Promise<SkillDeleteOut> {
    return request<SkillDeleteOut>(`/api/skills/${skillId}`, {
      method: 'DELETE',
    });
  },

  /** 通道 ①：本地上传 `.md/.txt/.json/.zip` 纯内存解析预览（只读不写库，走 FormData）。 */
  parseSkillFile(file: File): Promise<SkillPreviewOut> {
    const formData = new FormData();
    formData.append('file', file);
    return request<SkillPreviewOut>('/api/skills/parse-file', {
      method: 'POST',
      body: formData,
      timeoutMs: SKILL_IMPORT_TIMEOUT_MS,
    });
  },

  /** 通道 ②：粘贴 Git 命令 / GitHub 链接 / 公开 md 直链安全拉取预览（只读不写库）。 */
  fetchGitSkill(payload: SkillFetchGitIn): Promise<SkillPreviewOut> {
    return request<SkillPreviewOut>('/api/skills/fetch-git', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: SKILL_IMPORT_TIMEOUT_MS,
    });
  },

  /** 只读获取完整技能包的文件清单、斜杠命令与已忽略脚本（`GET /api/skills/{skill_id}/files`）。 */
  getSkillFiles(skillId: number): Promise<SkillPackageFilesOut> {
    return request<SkillPackageFilesOut>(`/api/skills/${skillId}/files`);
  },

  /** 按相对路径只读拉取完整技能包内单份文档正文（`GET /api/skills/{skill_id}/files/content`）。 */
  getSkillFileContent(skillId: number, path: string): Promise<SkillFileContentOut> {
    const params = new URLSearchParams({ path });
    return request<SkillFileContentOut>(
      `/api/skills/${skillId}/files/content?${params.toString()}`,
    );
  },

  /** 查询指定学习目标下已绑定的 Skill 列表。 */
  getGoalSkills(goalId: number): Promise<GoalSkillOut[]> {
    return request<GoalSkillOut[]>(`/api/goals/${goalId}/skills`);
  },

  /** 原子替换指定学习目标的 Skill 绑定列表（去重保序，最多 2 个）。 */
  replaceGoalSkills(goalId: number, payload: GoalSkillsBindIn): Promise<GoalSkillOut[]> {
    return request<GoalSkillOut[]>(`/api/goals/${goalId}/skills`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 一键绑定并激活单个 Skill 到指定目标（已绑定幂等，超 2 个返回 400）。 */
  bindGoalSkill(goalId: number, skillId: number): Promise<GoalSkillOut> {
    return request<GoalSkillOut>(`/api/goals/${goalId}/skills/${skillId}`, {
      method: 'POST',
    });
  },

  /** 解绑目标与 Skill（仅解除关联，绝不删除 Skill 本体）。 */
  unbindGoalSkill(goalId: number, skillId: number): Promise<GoalSkillUnbindOut> {
    return request<GoalSkillUnbindOut>(`/api/goals/${goalId}/skills/${skillId}`, {
      method: 'DELETE',
    });
  },

  // ---------------- 七、系统设置、大模型连接与壁纸 ----------------

  /** 获取完整系统设置（外观、专注、大模型配置）。 */
  getSettings(): Promise<SettingsOut> {
    return request<SettingsOut>('/api/settings');
  },

  /** 局部或整体更新系统设置，并返回持久化后的最新完整结构。 */
  updateSettings(payload: SettingsUpdateIn): Promise<SettingsOut> {
    return request<SettingsOut>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 获取侧边栏四态大模型连接健康状态。 */
  getLlmHealth(): Promise<LlmHealthOut> {
    return request<LlmHealthOut>('/api/llm/health');
  },

  /** 测试当前或指定的大模型配置连通性。 */
  testLlm(payload: LlmTestIn = {}): Promise<LlmTestOut> {
    return request<LlmTestOut>('/api/llm/test', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: LLM_TEST_TIMEOUT_MS,
    });
  },

  /** 上传自定义首页学习大厅插画，并持久化为自定义插画模式。 */
  uploadHeroWallpaper(file: File): Promise<HeroWallpaperUploadOut> {
    const formData = new FormData();
    formData.append('file', file);
    return request<HeroWallpaperUploadOut>('/api/theme/hero-wallpaper', {
      method: 'POST',
      body: formData,
      timeoutMs: WALLPAPER_UPLOAD_TIMEOUT_MS,
    });
  },

  /** 删除自定义大厅插画，恢复自动随四时段变换的默认插画。 */
  resetHeroWallpaper(): Promise<HeroWallpaperResetOut> {
    return request<HeroWallpaperResetOut>('/api/theme/hero-wallpaper', {
      method: 'DELETE',
    });
  },

  /** 上传自定义软件全局背景壁纸加入个人壁纸库并立即启用。 */
  uploadAppWallpaper(file: File): Promise<AppWallpaperUploadOut> {
    const formData = new FormData();
    formData.append('file', file);
    return request<AppWallpaperUploadOut>('/api/theme/app-wallpapers', {
      method: 'POST',
      body: formData,
      timeoutMs: WALLPAPER_UPLOAD_TIMEOUT_MS,
    });
  },

  /** 删除个人全局壁纸库中的单张图片（filename 不含 /uploads/ 前缀）。 */
  deleteAppWallpaper(filename: string): Promise<AppWallpaperStateOut> {
    return request<AppWallpaperStateOut>(
      `/api/theme/app-wallpapers/${encodeURIComponent(filename)}`,
      { method: 'DELETE' },
    );
  },

  /** 清空全部软件全局背景壁纸并恢复纯净主题底色（不影响首页大厅插画）。 */
  clearAppWallpapers(): Promise<AppWallpaperStateOut> {
    return request<AppWallpaperStateOut>('/api/theme/app-wallpapers', {
      method: 'DELETE',
    });
  },

  /** 获取本地非敏感数据 JSON 导出下载地址。 */
  getDataExportUrl(): string {
    return '/api/data/export';
  },

  // ---------------- 八、Phase 3 · 学习舱资料库、笔记与多模态视觉助教 ----------------

  /** 获取学习资料库列表（支持按资料类型与学习目标筛选）。 */
  getResources(
    options: { resourceType?: ResourceType; goalId?: number } = {},
  ): Promise<ResourceOut[]> {
    const params = new URLSearchParams();
    if (options.resourceType) {
      params.set('resource_type', options.resourceType);
    }
    if (typeof options.goalId === 'number') {
      params.set('goal_id', String(options.goalId));
    }
    const query = params.toString();
    return request<ResourceOut[]>(query ? `/api/resources?${query}` : '/api/resources');
  },

  /** 登记一条本地视频 / PDF / 网页学习资料（零拷贝，同路径自动去重）。 */
  createResource(payload: ResourceCreateIn): Promise<ResourceOut> {
    return request<ResourceOut>('/api/resources', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 读取单条学习资料详情。 */
  getResource(resourceId: number): Promise<ResourceOut> {
    return request<ResourceOut>(`/api/resources/${resourceId}`);
  },

  /** 局部更新学习资料（改名、重新定位路径、更换字幕、绑定/解绑目标）。 */
  updateResource(resourceId: number, payload: ResourceUpdateIn): Promise<ResourceOut> {
    return request<ResourceOut>(`/api/resources/${resourceId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 高频轻量断点保存（视频秒数/总时长或 PDF 页码/总页数）。 */
  saveResourceProgress(
    resourceId: number,
    payload: ResourceProgressIn,
  ): Promise<ResourceOut> {
    return request<ResourceOut>(`/api/resources/${resourceId}/progress`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除资料书签及名下笔记（严禁触碰硬盘原始文件）。 */
  deleteResource(resourceId: number): Promise<ResourceDeleteOut> {
    return request<ResourceDeleteOut>(`/api/resources/${resourceId}`, {
      method: 'DELETE',
    });
  },

  /** 本地视频/PDF 流式地址（后端原生支持 HTTP 206 Range 分片）。 */
  getResourceStreamUrl(resourceId: number): string {
    return `/api/resources/${resourceId}/stream`;
  },

  /** 外挂 WebVTT 字幕流地址（后端自动将 `.srt` 实时转为标准 WEBVTT）。 */
  getResourceSubtitleUrl(resourceId: number): string {
    return `/api/resources/${resourceId}/subtitle`;
  },

  /** 0 Token 预处理上下文抽取（视频当前时间窗字幕或 PDF 当前页/邻页正文）。 */
  getResourceContext(
    resourceId: number,
    options: { at?: number; window?: number } = {},
  ): Promise<ResourceContextOut> {
    const params = new URLSearchParams();
    if (typeof options.at === 'number' && Number.isFinite(options.at)) {
      params.set('at', String(options.at));
    }
    if (typeof options.window === 'number' && Number.isFinite(options.window)) {
      params.set('window', String(options.window));
    }
    const query = params.toString();
    return request<ResourceContextOut>(
      query
        ? `/api/resources/${resourceId}/context?${query}`
        : `/api/resources/${resourceId}/context`,
    );
  },

  /** 获取某学习资料的全部时间戳/页码笔记（按锚点升序）。 */
  getResourceNotes(resourceId: number): Promise<ResourceNoteOut[]> {
    return request<ResourceNoteOut[]>(`/api/resources/${resourceId}/notes`);
  },

  /** 新建时间戳/页码笔记（锚点标签为空时后端自动格式化）。 */
  createResourceNote(
    resourceId: number,
    payload: ResourceNoteCreateIn,
  ): Promise<ResourceNoteOut> {
    return request<ResourceNoteOut>(`/api/resources/${resourceId}/notes`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** 局部更新单条学习笔记。 */
  updateResourceNote(
    noteId: number,
    payload: ResourceNoteUpdateIn,
  ): Promise<ResourceNoteOut> {
    return request<ResourceNoteOut>(`/api/notes/${noteId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 删除单条学习笔记。 */
  deleteResourceNote(noteId: number): Promise<ResourceNoteDeleteOut> {
    return request<ResourceNoteDeleteOut>(`/api/notes/${noteId}`, {
      method: 'DELETE',
    });
  },

  /** 学习舱低 Token 多模态视觉助教（支持纯文本、单帧原画、局部框选与编号分镜）。 */
  aiCabinAsk(payload: AiCabinAskIn): Promise<AiCabinAskOut> {
    return request<AiCabinAskOut>('/api/ai/cabin-ask', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
    });
  },

  // ---------------- 九、Phase 3 · T3.1c 配套讲义绑定、总结缓存与全篇课程总结流水线 ----------------

  /** 查询视频课程绑定的配套 PDF 讲义。 */
  getResourceHandout(resourceId: number): Promise<ResourceHandoutOut> {
    return request<ResourceHandoutOut>(`/api/resources/${resourceId}/handout`);
  },

  /** 为视频课程绑定或解绑配套 PDF 讲义（`handout_id: null` 解绑）。 */
  bindResourceHandout(
    resourceId: number,
    payload: ResourceHandoutBindIn,
  ): Promise<ResourceHandoutOut> {
    return request<ResourceHandoutOut>(`/api/resources/${resourceId}/handout`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 读取单条资料的全篇课程总结本地持久化缓存（未生成返回 null）。 */
  getResourceSummary(resourceId: number): Promise<ResourceSummaryCacheOut | null> {
    return request<ResourceSummaryCacheOut | null>(`/api/resources/${resourceId}/summary`);
  },

  /** 清空单条资料的全篇课程总结本地缓存。 */
  deleteResourceSummary(resourceId: number): Promise<ResourceSummaryDeleteOut> {
    return request<ResourceSummaryDeleteOut>(`/api/resources/${resourceId}/summary`, {
      method: 'DELETE',
    });
  },

  /** PDF 区间 0 Token 文本抽取（单次最多 30 页、总字数 ≤ 6000 字）。 */
  getPdfPagesText(
    resourceId: number,
    options: { startPage?: number; endPage?: number } = {},
  ): Promise<PdfPagesTextOut> {
    const params = new URLSearchParams();
    if (typeof options.startPage === 'number' && Number.isFinite(options.startPage)) {
      params.set('start_page', String(Math.max(1, Math.round(options.startPage))));
    }
    if (typeof options.endPage === 'number' && Number.isFinite(options.endPage)) {
      params.set('end_page', String(Math.max(1, Math.round(options.endPage))));
    }
    const query = params.toString();
    return request<PdfPagesTextOut>(
      query
        ? `/api/resources/${resourceId}/pdf-pages-text?${query}`
        : `/api/resources/${resourceId}/pdf-pages-text`,
    );
  },

  /** 长视频单段分窗提炼（只读不写库，支持 AbortSignal 随时中断）。 */
  aiCabinSummarizeChunk(
    payload: AiCabinSummarizeChunkIn,
    signal?: AbortSignal,
  ): Promise<AiCabinSummarizeChunkOut> {
    return request<AiCabinSummarizeChunkOut>('/api/ai/cabin-summarize-chunk', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      signal,
    });
  },

  /** 全篇课程总结最终汇总 / 短视频一步总结 / 精准听课复盘 / PDF 章节总结（成功后自动写本地缓存）。 */
  aiCabinSummarizeFull(
    payload: AiCabinSummarizeFullIn,
    signal?: AbortSignal,
  ): Promise<ResourceSummaryCacheOut> {
    return request<ResourceSummaryCacheOut>('/api/ai/cabin-summarize-full', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      signal,
    });
  },

  // ---------------- 十、Phase 3 · T3.1d/e 选装离线听课引擎与单视频流式语音转写 ----------------

  /** 获取本地离线听课引擎（SenseVoice-Small int8 + Silero VAD）状态与安装进度。 */
  getAsrStatus(): Promise<AsrEngineStatusOut> {
    return request<AsrEngineStatusOut>('/api/asr/status');
  },

  /** 一键现场安装离线听课引擎（约 230MB，后端守护线程执行，重复调用幂等）。 */
  installAsr(payload?: AsrInstallIn): Promise<AsrEngineStatusOut> {
    return request<AsrEngineStatusOut>('/api/asr/install', {
      method: 'POST',
      body: JSON.stringify(payload ?? { model_name: 'sensevoice-small' }),
    });
  },

  /** 中止当前离线听课引擎安装并清理残留 `.part` 文件。 */
  cancelAsrInstall(): Promise<AsrEngineStatusOut> {
    return request<AsrEngineStatusOut>('/api/asr/install/cancel', {
      method: 'POST',
    });
  },

  /** 卸载本地语音模型释放磁盘空间（安装或任意转写进行中返回 HTTP 409 中文提示）。 */
  deleteAsrModel(): Promise<AsrModelDeleteOut> {
    return request<AsrModelDeleteOut>('/api/asr/model', {
      method: 'DELETE',
    });
  },

  /** 启动单条视频的流式离线语音转写 `.srt` 字幕（已有字幕且 `force=false` 秒返复用态）。 */
  startResourceTranscribe(
    resourceId: number,
    payload?: ResourceTranscribeIn,
  ): Promise<TranscribeJobOut> {
    return request<TranscribeJobOut>(`/api/resources/${resourceId}/transcribe`, {
      method: 'POST',
      body: JSON.stringify(payload ?? { language: 'auto', force: false }),
    });
  },

  /** 查询单条视频的离线转写实时进度（从未启动返回 `status="idle"`）。 */
  getResourceTranscribeStatus(resourceId: number): Promise<TranscribeJobOut> {
    return request<TranscribeJobOut>(`/api/resources/${resourceId}/transcribe/status`);
  },

  /** 取消单条视频进行中的离线语音转写任务。 */
  cancelResourceTranscribe(resourceId: number): Promise<TranscribeJobOut> {
    return request<TranscribeJobOut>(`/api/resources/${resourceId}/transcribe/cancel`, {
      method: 'POST',
    });
  },

  // ---------------- 十一、Phase 3 · T3.2 网页净化规则预设库与域名自定义覆盖 ----------------

  /** 获取内置 7 套网页净化预设与全部域名自定义覆盖规则。 */
  getPurifyPresets(): Promise<PurifyPresetsOut> {
    return request<PurifyPresetsOut>('/api/resources/purify-presets');
  },

  /** 保存或清空（`css: ""` 恢复内置默认）指定域名的自定义网页净化 CSS 规则。 */
  savePurifyDomainRule(
    domain: string,
    payload: PurifyDomainRuleIn,
  ): Promise<PurifyDomainRuleOut> {
    return request<PurifyDomainRuleOut>(
      `/api/resources/purify-presets/${encodeURIComponent(domain)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
  },

  // ---------------- 十二、Phase 3 · T3.2c/d WASAPI 实时听课与下课一键复盘 ----------------

  /** 获取系统声音实时听课状态（依赖就绪度、录制时长、句数与最近 6 条滚动字幕）。 */
  getLiveAsrStatus(): Promise<LiveAsrStatusOut> {
    return request<LiveAsrStatusOut>('/api/asr/live/status');
  },

  /** 一键安装 97.8KB Windows WASAPI 音频采集模块（PyAudioWPatch，后端幂等防重入）。 */
  installLiveAsrAudio(): Promise<LiveAsrStatusOut> {
    return request<LiveAsrStatusOut>('/api/asr/live/install-audio', {
      method: 'POST',
    });
  },

  /** 开启系统声音实时听课（只录系统输出环回，绝不碰麦克风；已在录时幂等返回当前状态）。 */
  startLiveAsr(payload?: LiveAsrStartIn): Promise<LiveAsrStatusOut> {
    return request<LiveAsrStatusOut>('/api/asr/live/start', {
      method: 'POST',
      body: JSON.stringify(payload ?? { language: 'auto', clear_previous: false }),
    });
  },

  /** 停止系统声音实时听课并排空尾段字幕。 */
  stopLiveAsr(): Promise<LiveAsrStatusOut> {
    return request<LiveAsrStatusOut>('/api/asr/live/stop', {
      method: 'POST',
    });
  },

  /** 清空实时听写内存逐字稿与累计时长（录制中返回 HTTP 409 中文提示）。 */
  clearLiveAsr(): Promise<LiveAsrStatusOut> {
    return request<LiveAsrStatusOut>('/api/asr/live/clear', {
      method: 'POST',
    });
  },

  /** 基于实时听写逐字稿与可选 0~2 张板书图生成四段学霸复盘讲义（135s 超时，只读不写库）。 */
  aiLiveSummarize(
    payload: AiLiveSummarizeIn,
    signal?: AbortSignal,
  ): Promise<AiLiveSummarizeOut> {
    return request<AiLiveSummarizeOut>('/api/ai/live-summarize', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      signal,
    });
  },

  // ---------------- 十三、Phase 3 · T3.3 开源 MOD 插件生态 ----------------

  /** 扫描用户 `data/plugins` 目录与内置官方示例模板（损坏目录返回 valid=false 不抛 500）。 */
  getPlugins(): Promise<PluginListOut> {
    return request<PluginListOut>('/api/plugins');
  },

  /** 一键安装内置官方示例 MOD（默认 `official-flashcards`；同 ID 存在且不覆盖返回 HTTP 409）。 */
  installSamplePlugin(payload?: PluginInstallSampleIn): Promise<PluginInfoOut> {
    return request<PluginInfoOut>('/api/plugins/install-sample', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },

  /** 上传安装 `.zip` 社区 MOD 扩展包（仅纯 Web 静态资产，≤ 5 MB，走 FormData）。 */
  importPluginZip(
    file: File,
    options: { enable?: boolean; overwrite?: boolean } = {},
  ): Promise<PluginInfoOut> {
    const params = new URLSearchParams();
    if (typeof options.enable === 'boolean') {
      params.set('enable', String(options.enable));
    }
    if (typeof options.overwrite === 'boolean') {
      params.set('overwrite', String(options.overwrite));
    }
    const query = params.toString();
    const formData = new FormData();
    formData.append('file', file);
    return request<PluginInfoOut>(
      query ? `/api/plugins/import-zip?${query}` : '/api/plugins/import-zip',
      {
        method: 'POST',
        body: formData,
        timeoutMs: PLUGIN_ZIP_IMPORT_TIMEOUT_MS,
      },
    );
  },

  /** 获取单个已安装 MOD 详情。 */
  getPlugin(modId: string): Promise<PluginInfoOut> {
    return request<PluginInfoOut>(`/api/plugins/${encodeURIComponent(modId)}`);
  },

  /** 启用或停用指定 MOD（持久化到 `app_settings["plugins.enabled_ids"]`）。 */
  setPluginEnabled(modId: string, payload: PluginEnabledIn): Promise<PluginInfoOut> {
    return request<PluginInfoOut>(`/api/plugins/${encodeURIComponent(modId)}/enabled`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** 卸载指定 MOD（默认保留隔离存储，`clearStorage: true` 时同步清空）。 */
  deletePlugin(
    modId: string,
    options: { clearStorage?: boolean; clear_storage?: boolean } = {},
  ): Promise<PluginDeleteOut> {
    const params = new URLSearchParams();
    const shouldClear = options.clearStorage ?? options.clear_storage;
    if (typeof shouldClear === 'boolean') {
      params.set('clear_storage', String(shouldClear));
    }
    const query = params.toString();
    const basePath = `/api/plugins/${encodeURIComponent(modId)}`;
    return request<PluginDeleteOut>(query ? `${basePath}?${query}` : basePath, {
      method: 'DELETE',
    });
  },

  /** 读取单 MOD 独立隔离 KV 存储。 */
  getPluginStorage(modId: string): Promise<PluginStorageOut> {
    return request<PluginStorageOut>(`/api/plugins/${encodeURIComponent(modId)}/storage`);
  },

  /** 写入单 MOD 独立隔离 KV 存储（要求已启用且序列化后 ≤ 2 MB）。 */
  savePluginStorage(
    modId: string,
    payload: PluginStorageUpdateIn,
  ): Promise<PluginStorageOut> {
    return request<PluginStorageOut>(`/api/plugins/${encodeURIComponent(modId)}/storage`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** SDK v1.1 结构化 AI 拆卡（只读不写库，仅应在用户明示确认后调用，135s 超时保护）。 */
  aiGenerateFlashcards(
    payload: AiFlashcardsGenerateIn,
    signal?: AbortSignal,
  ): Promise<AiFlashcardsGenerateOut> {
    return request<AiFlashcardsGenerateOut>('/api/ai/generate-flashcards', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      signal,
    });
  },
};
