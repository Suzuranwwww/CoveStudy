# Phase 2 前后端强契约与 L3 数据库规范 (`docs/contracts/PHASE2_API.md`)

> **适用工单**：`T2.1`（L3 三表迁移 + 目标/任务/小结 CRUD + 日历/首页联动）~ `T2.5`（前端目标闭环、费曼验收、学习时光机与 AI 伴学工作台）  
> **L3 审批状态**：✅ **已获项目负责人正式批准**（2026-11-25）。原有 3 表（`focus_sessions`、`app_settings`、`llm_call_log`）结构 **0 修改**，100% 兼容历史专注数据。  
> **单一真源原则**：后端 `app/backend/schemas.py` 与前端 `app/frontend/src/types/api.ts` 必须严格 1:1 遵循本文档字段名与语义；业务错误统一返回 `{"detail": "通俗中文提示"}`。

---

## 一、L3 新增 SQLite 表结构（3 张精简表）

在 `app/backend/core/db_manager.py` 的 `SCHEMA_SQL` 与 `INDEX_SQL` 中以 `CREATE TABLE IF NOT EXISTS` 幂等追加：

### 表 4：`study_goals`（通用多学习目标）
```sql
CREATE TABLE IF NOT EXISTS study_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#227ead',     -- 6 位 HEX 色值，同步点亮日历里程碑色条
    target_date TEXT,                          -- 可选截止日期 YYYY-MM-DD（空则无截止日）
    current_stage TEXT NOT NULL DEFAULT '',    -- 当前所处学习阶段简述
    status TEXT NOT NULL DEFAULT 'active',     -- 'active' | 'completed' | 'archived'
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,                  -- YYYY-MM-DD HH:MM:SS
    updated_at TEXT NOT NULL
);
```

### 表 5：`goal_tasks`（两层上限极简行动清单，严禁多级嵌套）
```sql
CREATE TABLE IF NOT EXISTS goal_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER,                           -- 关联 study_goals.id（允许 NULL 表示独立临时微任务）
    title TEXT NOT NULL,
    stage_label TEXT NOT NULL DEFAULT '',      -- 轻量阶段分组标签（如“第 1 周 · 基础”）
    planned_date TEXT,                         -- 可选计划日 YYYY-MM-DD；早于今天且未完成时自动温和顺延
    est_mins INTEGER NOT NULL DEFAULT 25,      -- 预估时长（5~240 分钟）
    status TEXT NOT NULL DEFAULT 'todo',       -- 'todo' | 'done'
    completed_at TEXT,                         -- 完成本地时间戳（未完成为 NULL）
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
```
* **关联与历史数据保护铁律**：
  * 既有 `focus_sessions.task_id` 正式关联 `goal_tasks.id`（不改 `focus_sessions` 表结构）；
  * 删除任务时：`UPDATE focus_sessions SET task_id = NULL WHERE task_id = ?`、`UPDATE study_reflections SET task_id = NULL WHERE task_id = ?`，**绝不级联删除历史专注记录或认知卡**；
  * 删除目标时：先将属于该目标下任务的 `focus_sessions.task_id` 置 `NULL`，将 `study_reflections` 的 `goal_id`/`task_id` 置 `NULL`，再删除该目标下 `goal_tasks` 及该 `study_goals` 行。

### 表 6：`study_reflections`（收工 10 秒小结 & AI 费曼认知卡）
```sql
CREATE TABLE IF NOT EXISTS study_reflections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,                        -- 可选关联 focus_sessions.id
    goal_id INTEGER,                           -- 可选关联 study_goals.id
    task_id INTEGER,                           -- 可选关联 goal_tasks.id
    date TEXT NOT NULL,                        -- YYYY-MM-DD（驱动日历「学习时光机」抽屉）
    user_note TEXT NOT NULL DEFAULT '',        -- 用户 10 秒大白话心得 / 卡点
    ai_questions_json TEXT NOT NULL DEFAULT '[]', -- JSON 数组: [{question, user_answer, feedback}]
    knowledge_card TEXT NOT NULL DEFAULT '',   -- AI 提炼的核心认知卡
    mastery_level INTEGER NOT NULL DEFAULT 0,  -- 0=未检验 | 1=初识 | 2=基本掌握 | 3=扎实掌握
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

### 新增索引
```sql
CREATE INDEX IF NOT EXISTS idx_goals_status_date ON study_goals (status, target_date);
CREATE INDEX IF NOT EXISTS idx_tasks_goal_status ON goal_tasks (goal_id, status, planned_date);
CREATE INDEX IF NOT EXISTS idx_reflections_date ON study_reflections (date);
CREATE INDEX IF NOT EXISTS idx_reflections_goal ON study_reflections (goal_id);
```

---

## 二、`T2.1` 核心离线业务接口（目标 / 任务 / 顺延队列 / 小结 / 日历与首页联动）

### 2.1 学习目标 (`/api/goals`)

* **`GET /api/goals?status=active`**
  * `status` 可选值：`"active"`（默认）/ `"completed"` / `"archived"` / `"all"`。
  * 返回 `list[GoalOut]`，按 `sort_order ASC, id DESC` 排序：
    ```json
    [
      {
        "id": 1,
        "title": "Python 数据分析实战",
        "description": "完成 Pandas 与可视化核心项目",
        "color": "#227ead",
        "target_date": "2027-01-15",
        "current_stage": "第 1 阶段 · 基础语法",
        "status": "active",
        "sort_order": 0,
        "created_at": "2026-11-25 09:00:00",
        "updated_at": "2026-11-25 09:00:00",
        "total_tasks": 8,
        "completed_tasks": 3,
        "total_focus_mins": 180,
        "days_left": 51
      }
    ]
    ```
  * 说明：`days_left` 在 `target_date` 存在时为 `(target_date - today).days`（允许负数或 0），无 `target_date` 时为 `null`；`total_focus_mins` 统计关联到该目标下所有 `goal_tasks` 的 `focus_sessions.actual_mins` 总和。

* **`POST /api/goals`**
  * 请求体 `GoalCreateIn`：`title`（必填 `1~80` 字）、`description`（默认 `""`）、`color`（默认 `"#227ead"`，校验 `^#[0-9a-fA-F]{6}$`）、`target_date`（可选 `YYYY-MM-DD`）、`current_stage`（默认 `""`）。
  * 返回 `GoalOut`（HTTP 200）。

* **`PUT /api/goals/{goal_id}`**
  * 请求体 `GoalUpdateIn`（局部更新）：`title`, `description`, `color`, `target_date`（允许传 `""` 清空截止日）, `current_stage`, `status`（`active|completed|archived`）, `sort_order`。不存在返回 404 中文提示。

* **`DELETE /api/goals/{goal_id}`**
  * 按安全铁律保护历史专注与认知卡后删除目标及下属行动项，返回 `{"deleted": true, "id": goal_id}`（不存在返回 404）。

### 2.2 极简行动项与今日限流队列 (`/api/tasks`)

* **`GET /api/tasks?goal_id=&status=all`**
  * `goal_id` 可选整数（不传则查全部），`status` 可选 `"all"` / `"todo"` / `"done"`。
  * 返回 `list[TaskOut]`：
    ```json
    [
      {
        "id": 10,
        "goal_id": 1,
        "goal_title": "Python 数据分析实战",
        "goal_color": "#227ead",
        "title": "跑通 Pandas 数据透视表练习",
        "stage_label": "第 1 阶段 · 基础语法",
        "planned_date": "2026-11-25",
        "est_mins": 25,
        "status": "todo",
        "completed_at": null,
        "rolled_over": false,
        "sort_order": 0,
        "created_at": "2026-11-25 09:05:00"
      }
    ]
    ```
  * `rolled_over`: 当 `status == "todo"` 且 `planned_date` 非空且 `planned_date < today` 时为 `true`，否则 `false`（前端温和显示“温和顺延”，绝不标刺眼红字逾期）。

* **`GET /api/tasks/today?limit=3`**（**零耗能“今日最多 3 件事”核心算法**）
  * `limit` 默认 `3`（合法范围 `1~10`）。
  * 排序与挑选规则（仅从 `status == 'todo'` 且所属目标为 `active` 或独立任务 `goal_id IS NULL` 中挑选）：
    1. 优先级 1：`planned_date == today`（按 `sort_order ASC, id ASC`）
    2. 优先级 2：`planned_date < today`（温和顺延项，按 `planned_date DESC, sort_order ASC, id ASC`）
    3. 优先级 3：`planned_date IS NULL`（无固定日期的下一步微任务，按目标 `sort_order ASC, task.sort_order ASC, task.id ASC`）
  * 返回 `TodayTasksOut`：
    ```json
    {
      "date": "2026-11-25",
      "limit": 3,
      "items": [],
      "done_today_count": 1,
      "pending_total_count": 7
    }
    ```

* **`POST /api/tasks`**（单条新增）
  * 请求体 `TaskCreateIn`：`title`（必填 `1~120` 字）、`goal_id`（可选，传非空时须校验目标存在否则 404）、`stage_label`（默认 `""`）、`planned_date`（可选 `YYYY-MM-DD`）、`est_mins`（默认 `25`，范围 `5~240`）。返回 `TaskOut`。

* **`POST /api/tasks/batch`**（批量落盘，专供 AI 30 秒计划勾删后一键保存）
  * 请求体 `TaskBatchCreateIn`：`goal_id: int | None = None`, `tasks: list[TaskBatchItemIn]`（1~50 条，每条含 `title`, `stage_label`, `planned_date`, `est_mins`）。在单个 `BEGIN IMMEDIATE` 事务中原子写入并返回 `list[TaskOut]`。

* **`PUT /api/tasks/{task_id}`**
  * 请求体 `TaskUpdateIn`（局部更新）：`title`, `goal_id`, `stage_label`, `planned_date`（传 `""` 清空日期）, `est_mins`, `status`（切换为 `"done"` 时后端自动写入 `completed_at`；切回 `"todo"` 时清空 `completed_at`）, `sort_order`。返回 `TaskOut`。

* **`DELETE /api/tasks/{task_id}`**
  * 先置空关联 `focus_sessions.task_id` / `study_reflections.task_id` 再删除，返回 `{"deleted": true, "id": task_id}`。

### 2.3 收工 10 秒小结与认知卡 (`/api/reflections`)

* **`GET /api/reflections?goal_id=&date=&limit=30`**
  * 返回 `list[ReflectionOut]`（按 `created_at DESC, id DESC`）：
    ```json
    [
      {
        "id": 5,
        "session_id": 15,
        "goal_id": 1,
        "goal_title": "Python 数据分析实战",
        "task_id": 10,
        "task_title": "跑通 Pandas 数据透视表练习",
        "date": "2026-11-25",
        "user_note": "搞懂了 groupby 和 pivot_table 的区别，但多层索引还容易混。",
        "ai_questions": [
          {
            "question": "如果同一天同一分类有多条记录，pivot_table 默认怎么处理？",
            "user_answer": "默认取平均值 mean",
            "feedback": "回答准确，实际业务常需显式指定 aggfunc='sum'。"
          }
        ],
        "knowledge_card": "groupby 适合分组聚合流水线；pivot_table 本质是二维透视表，遇重复键默认用 mean 聚合，财务/计数场景务必显式声明 aggfunc。",
        "mastery_level": 2,
        "created_at": "2026-11-25 21:20:00",
        "updated_at": "2026-11-25 21:22:00"
      }
    ]
    ```
  * 注意：数据库存 `ai_questions_json`（JSON 字符串），API 层自动序列化/反序列化为强类型数组 `ai_questions: list[FeynmanQAItem]`。

* **`POST /api/reflections`**
  * 请求体 `ReflectionCreateIn`：`session_id?`, `goal_id?`, `task_id?`（若传 `task_id` 且未传 `goal_id`，后端自动补全对应任务的 `goal_id`）, `date?`（默认今天 `YYYY-MM-DD`）, `user_note`（`0~2000` 字）, `knowledge_card?`, `mastery_level?`（`0~3`）。返回 `ReflectionOut`。

* **`PUT /api/reflections/{reflection_id}`** & **`DELETE /api/reflections/{reflection_id}`**
  * 支持局部更新 `user_note`、`ai_questions`、`knowledge_card`、`mastery_level`；删除返回 `{"deleted": true, "id": reflection_id}`。

### 2.4 Phase 1 既有接口的向后兼容增强（绝不破坏原有 36 条测试！）

1. **`GET /api/home/summary`** — 保留全部 Phase 1 字段，新增 3 个带默认值的扩展字段：
   * `next_milestone: GoalMilestoneSummaryOut | None = None`（最近一个 `status='active'` 且 `target_date >= today` 的目标，含 `{id, title, target_date, days_left, color, current_stage}`；若无未来截止日但有活跃目标，可返回排序第一的活跃目标且 `target_date=None, days_left=None`）
   * `today_tasks: list[TaskOut] = []`（复用今日限流 3 件事逻辑）
   * `resume_hint: ResumeHintOut | None = None`（优先取今日队列第 1 条待办，含 `{task_id, task_title, goal_id, goal_title, est_mins}`，供首页大厅「一键续学」直启专注）
2. **`GET /api/calendar/month`** — 保留 42 格全部字段：
   * `days[i].milestones` 正式由 `study_goals`（`status='active'` 且 `target_date == day.date`）动态填充 `[{id, title, color}]`！
   * `days[i]` 新增 `reflection_count: int = 0`（当天认知卡/小结条数，供日历格子展示轻柔星标）。
3. **`GET /api/calendar/day/{date_str}`** — 升级为「学习时光机」：
   * `sessions[i]` 新增 `task_title: str = ""` 与 `goal_title: str = ""`（关联 `goal_tasks` / `study_goals` 左连接查询，自由专注为空串）；
   * 响应根对象新增 `reflections: list[ReflectionOut] = []` 与 `milestones: list[MilestoneOut] = []`。
4. **`GET /api/data/export`** — 在导出 JSON 中追加 `study_goals`、`goal_tasks`、`study_reflections` 三个列表，依然严格不含明文 `api_key`。

---

## 三、`T2.2` 低 Token AI 后端引擎契约（预定义，供 `T2.2` 与前端统一对齐）

所有 `/api/ai/*` 接口强制遵守 **`T-10`**（`timeout=30.0`、全异常捕获返回通俗中文 `detail`、每次调用无论成功失败均写入 `llm_call_log` 驱动左下角健康灯；若未配置激活模型，返回 HTTP 400 中文提示“请先在「偏好设置 → 大模型连接」中配置并启用模型，离线核心功能仍可正常使用”）：

1. **`POST /api/ai/plan-breakdown`**（30 秒极简拆计划，不自动写库，由用户勾删确认后调 `POST /api/tasks/batch`）：
   * 请求：`{goal_title, description?, target_date?, daily_mins?: 60, current_level?: ""}`
   * 响应：`{stage_summary: str, tasks: [{title, stage_label, est_mins, day_offset}], latency_ms, total_tokens}`
2. **`POST /api/ai/feynman/probe`**（费曼拷打出题，仅 1~2 题，极低 Token）：
   * 请求：`{user_note, reflection_id?, goal_id?, task_id?}`
   * 响应：`{diagnosis: str, questions: list[str], latency_ms, total_tokens}`
3. **`POST /api/ai/feynman/evaluate`**（评估回答并提炼结构化认知卡，若传 `reflection_id` 则自动回写数据库）：
   * 请求：`{user_note, qa_pairs: [{question, user_answer}], reflection_id?, goal_id?}`
   * 响应：`{mastery_level: 1|2|3, feedback_list: list[str], knowledge_card: str, gap_tip: str, latency_ms, total_tokens}`
4. **`POST /api/ai/chat`**（绑定目标上下文伴学答疑，严格裁剪上下文 ≤ 最近 3 条认知卡 + 6 轮对话控 Token）：
   * 请求：`{message, goal_id?, history?: [{role, content}]}`
   * 响应：`{reply: str, context_used: str, latency_ms, total_tokens}`
5. **`POST /api/ai/weekly-review`**（基于最近 7 天真实专注与认知卡自动诊断）：
   * 请求：`{days?: 7}`
   * 响应：`{period_label: str, stats_summary: dict, highlights: list[str], bottlenecks: list[str], next_week_tips: list[str], latency_ms, total_tokens}`
