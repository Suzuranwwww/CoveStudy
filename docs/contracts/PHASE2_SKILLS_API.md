# V1.6「专 Skill 专办」目标级 AI 技能系统强契约 (`docs/contracts/PHASE2_SKILLS_API.md`)

> **适用工单**：`T2.7a`（L3 两表底座 + Skill CRUD + 本地文件解析 + Git/GitHub 纯文本拉取 + 目标绑定 API）与 `T2.7b`（AI 引擎专 Skill 注入 + AI 定制生成/浓缩 + 前端三合一安装与目标切换自动换装）  
> **L3 审批状态**：✅ **已获项目负责人正式批准**（2026-11-25）。原有 6 表结构 **0 修改**，100% 兼容历史数据。  
> **安全与省流铁律**：
> 1. **纯文本沙箱**：仅解析 `.md` / `.txt` / `.json` 与 `.zip` 内纯文本 Markdown，**严禁执行任何外来 `.py` / `.sh` / `.js` / `.exe` 脚本**；
> 2. **防 Token 膨胀**：单目标同时处于激活态（`enabled=1`）的 Skill **上限 2 个**；单条注入给模型的指令硬控截断 ≤ `1800` 字，超过 `2000` 字提示一键 AI 浓缩；
> 3. **专 Skill 专办**：切换目标瞬间自动切换/卸载对应 Skill，绝不串味；不绑定目标（通用模式）时不注入任何目标专属 Skill。

---

## 一、L3 新增 SQLite 表结构（2 张精简表）

在 `app/backend/core/db_manager.py` 的 `SCHEMA_SQL` 与 `INDEX_SQL` 中以 `CREATE TABLE IF NOT EXISTS` 幂等追加：

### 表 7：`ai_skills`（本地 AI 技能库）
```sql
CREATE TABLE IF NOT EXISTS ai_skills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,                          -- 技能名称（1~60 字，如“考公行测申论导师”）
    description TEXT NOT NULL DEFAULT '',        -- 一句话适用场景（≤ 200 字）
    instructions TEXT NOT NULL,                  -- 核心指令正文（1~6000 字）
    source_type TEXT NOT NULL DEFAULT 'manual',  -- 'manual' | 'upload' | 'git' | 'ai_generated'
    source_ref TEXT NOT NULL DEFAULT '',         -- 来源文件名 / GitHub 仓库地址（仅追溯展示）
    created_at TEXT NOT NULL,                    -- YYYY-MM-DD HH:MM:SS
    updated_at TEXT NOT NULL
);
```

### 表 8：`goal_skill_bindings`（目标与 Skill 多对多绑定表）
```sql
CREATE TABLE IF NOT EXISTS goal_skill_bindings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL,                    -- 关联 study_goals.id
    skill_id INTEGER NOT NULL,                   -- 关联 ai_skills.id
    enabled INTEGER NOT NULL DEFAULT 1,          -- 1=激活生效，0=暂挂起
    created_at TEXT NOT NULL,
    UNIQUE(goal_id, skill_id)
);
```

### 新增索引
```sql
CREATE INDEX IF NOT EXISTS idx_goal_skills_goal ON goal_skill_bindings (goal_id, enabled);
CREATE INDEX IF NOT EXISTS idx_goal_skills_skill ON goal_skill_bindings (skill_id);
```

### 删除保护与激活上限规则
* 删除 Skill（`delete_skill(skill_id)`）：同步删除 `goal_skill_bindings` 中对应 `skill_id` 的绑定行；
* 删除目标（`delete_goal(goal_id)`）：在既有保护历史专注与认知卡事务中，顺带清理 `goal_skill_bindings` 中该 `goal_id` 的绑定行（**绝不删除 `ai_skills` 技能本体**）；
* **激活上限（`MAX_ACTIVE_SKILLS_PER_GOAL = 2`）**：单个目标最多同时启用 2 个 Skill，超限时返回 HTTP 400 中文 `detail`：`"单个学习目标最多同时激活 2 个 Skill，以避免指令冲突与 Token 暴涨，请先解绑其中一个。"`。

---

## 二、`T2.7a` 确定性后端接口（CRUD / 文件解析 / Git 纯文本拉取 / 目标绑定）

### 2.1 技能库 CRUD (`/api/skills`)

* **`GET /api/skills`** — 返回 `list[SkillOut]`（按 `updated_at DESC, id DESC`）：
  ```json
  [
    {
      "id": 1,
      "name": "考公行测与申论导师",
      "description": "针对资料分析速算与申论踩点给分",
      "instructions": "你是一位严谨的公务员考试教练……",
      "source_type": "git",
      "source_ref": "github:example/kaogong-skill",
      "char_count": 640,
      "needs_condense": false,
      "bound_goal_ids": [2],
      "created_at": "2026-11-25 10:00:00",
      "updated_at": "2026-11-25 10:00:00"
    }
  ]
  ```
  * `needs_condense`：`char_count > 2000` 时为 `true`，提醒前端可点击一键 AI 浓缩。

* **`POST /api/skills`**（请求体 `SkillCreateIn`）：
  * 字段：`name`（必填 `1~60` 字）、`description`（默认 `""`，≤ `200` 字）、`instructions`（必填 `1~6000` 字）、`source_type`（`'manual'|'upload'|'git'|'ai_generated'`，默认 `'manual'`）、`source_ref`（默认 `""`，≤ `300` 字）、可选 `bind_goal_id: int | null = None`（若传入则在同一流程中校验目标存在且未超 2 个激活上限后一步绑定！）。
  * 返回 `SkillOut`（HTTP 200）。

* **`PUT /api/skills/{skill_id}`**（`SkillUpdateIn`，局部更新 `name` / `description` / `instructions`）→ `SkillOut`（不存在 404 中文提示）。

* **`DELETE /api/skills/{skill_id}`** → `{"deleted": true, "id": skill_id}`（同步解绑，不存在 404）。

### 2.2 通道 ①：本地上传解析预览（只读不写库）

* **`POST /api/skills/parse-file`**（`multipart/form-data`，文件字段 `file`）：
  * 允许扩展名：`.md`、`.txt`、`.json`、`.zip`；单文件大小上限 **`5MB`**；空文件或非法格式返回 HTTP 400 通俗中文 `detail`；
  * 安全解析：
    * `.md` / `.txt`：按 UTF-8（回退 GBK）解码；识别开头可选 `--- ... ---` YAML frontmatter 提取 `name` / `description`；无 frontmatter 时取首个 `# 标题` 或去后缀文件名作默认 `name`；
    * `.json`：读取 `name`/`description`/`instructions` 字段（校验为对象且含非空文本）；
    * `.zip`：纯内存 `zipfile` 读取（**严禁解压到磁盘**，严禁读取任何脚本/二进制），忽略含 `..` 的路径，优先查找 `SKILL.md`（大小写不敏感，深度最浅优先），其次 `README.md`，再次首个 `.md`/`.txt`；单文本条目读取上限 `512KB` 防 zip 炸弹；
  * 返回 `SkillPreviewOut`：
    ```json
    {
      "name": "考公行测速算技能",
      "description": "从 SKILL.md 解析的适用说明",
      "instructions": "正文内容（超过 6000 字自动截断并设 truncated=true）",
      "source_type": "upload",
      "source_ref": "kaogong-skill.zip -> SKILL.md",
      "raw_char_count": 1240,
      "truncated": false,
      "needs_condense": false
    }
    ```

### 2.3 通道 ②：粘贴 Git 命令或 GitHub 链接安全拉取预览（只读不写库）

* **`POST /api/skills/fetch-git`**（请求体 `SkillFetchGitIn`：`{"command_or_url": "git clone https://github.com/owner/repo.git"}`）：
  * **多格式智能识别**：
    1. `git clone https://github.com/owner/repo(.git)`（支持带前后额外命令如 `dsh plugin add "github:owner/repo#ref"`）
    2. `github:owner/repo` 或 `github:owner/repo#branch`
    3. `https://github.com/owner/repo` / `.../tree/<branch>/<subpath>`
    4. `https://github.com/owner/repo/blob/<branch>/<path/to/file.md>`
    5. `https://raw.githubusercontent.com/...` 或任意公开 `.md`/`.txt` HTTPS 直链
  * **防限流 + 防 SSRF 安全策略**：
    * 仅允许 `http://` / `https://` 公开地址，显式拦截 `localhost`、`127.*`、`10.*`、`172.16-31.*`、`192.168.*`、`169.254.*`、`::1` 等内网回环地址（返回 HTTP 400 中文提示）；
    * GitHub 仓库优先直接请求 `raw.githubusercontent.com/{owner}/{repo}/{branch}/{candidate}`（**完全绕开 GitHub API 60 次/小时匿名限流！**），按顺序尝试：指定文件（如有）→ `SKILL.md` → `skill/SKILL.md` → `README.md`（分支依次试指定分支 / `main` / `master`）；
    * 强制 **`timeout=10.0`**、单响应读取上限 **`512KB`**、全异常捕获返回 HTTP 400/502 通俗中文 `detail`（如“无法连接 GitHub 拉取该 Skill，请检查网络或改用本地上传导入”），绝不抛 500；
    * 成功解析 frontmatter/标题后返回统一 `SkillPreviewOut`（`source_type="git"`）。

### 2.4 目标与 Skill 绑定接口（专 Skill 专办）

* **`GET /api/goals/{goal_id}/skills`** → 返回该目标下已绑定的 `list[GoalSkillOut]`（`[{goal_id, skill_id, enabled, created_at, skill: SkillOut}]`；目标不存在 404）；
* **`PUT /api/goals/{goal_id}/skills`**（`GoalSkillsBindIn`: `{"skill_ids": [1, 2]}`）：
  * 校验目标存在、去重保序校验所有 `skill_id` 存在、校验 `len(skill_ids) <= 2`（超限返回 400 中文提示），单事务原子替换该目标绑定列表，返回最新 `list[GoalSkillOut]`；
* **`POST /api/goals/{goal_id}/skills/{skill_id}`** → 一键绑定并激活（若已绑定幂等返回；未绑定且当前激活数已满 2 个返回 400 中文提示）；
* **`DELETE /api/goals/{goal_id}/skills/{skill_id}`** → 解绑（不删 Skill 本体，返回 `{"unbound": true, "goal_id": goal_id, "skill_id": skill_id}`）。

### 2.5 数据导出向后兼容增强
* `GET /api/data/export` 追加 `ai_skills` 与 `goal_skill_bindings`（继续严禁含明文 `api_key`）。

---

## 三、`T2.7b` AI 引擎专 Skill 专办注入与通道 ③ 契约（供 `T2.7b` 实现）

1. **全链路专 Skill 专办自动注入（`app/backend/services/ai_service.py`）**：
   * 仅当传入有效 `goal_id`（或通过 `task_id` / `reflection_id` 反查到 `goal_id`）时，读取该目标下 `enabled=1` 的活跃 Skill（最多 2 个），每条指令硬截断 ≤ `1800` 字，以紧凑中文块注入 System Prompt；
   * 覆盖 3 大核心场景：
     * `POST /api/ai/chat`：绑定 `goal_id` 时注入对应 Skill，并在 `context_used` 中透明附加如 ` · 已启用 Skill：考公行测导师`；切到无 Skill 目标或通用模式时不注入；
     * `POST /api/ai/plan-breakdown`：请求体追加可选 `goal_id: int | None = None`，传入时注入该目标 Skill 指导计划拆解；
     * `POST /api/ai/feynman/probe` & `evaluate`：传入 `goal_id`（或关联 `task_id`/`reflection_id` 对应目标）时注入该目标 Skill 指导出题与点评。
2. **通道 ③：AI 现场定制生成 & 超长文档一键浓缩（`max_tokens=900`，只读不写库，走 `T-10` 30s 超时与 `llm_call_log`）**：
   * **`POST /api/ai/skills/generate`**：请求 `{requirement: str (1~500字), goal_id?: int | null, goal_title?: str}` → 返回 `{name, description, instructions, latency_ms, total_tokens}`；
   * **`POST /api/ai/skills/condense`**：请求 `{raw_text: str (1~20000字), name?: str}` → 把超长第三方文档浓缩为 ≤ 1500 字高密度可执行指令，返回 `{name, description, instructions, latency_ms, total_tokens}`。
