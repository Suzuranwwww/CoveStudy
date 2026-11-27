# Phase 3 · 第一棒「本地视频 / PDF 原生学习舱 & 低 Token 分镜视觉助教」强契约 (`docs/contracts/PHASE3_CABIN_API.md`)

> **适用工单**：
> * **`T3.1a`**（`dsv4.1flash1017`）：L3 两表（`study_resources`、`resource_notes`）+ 资料库与时间戳/页码笔记 CRUD + HTTP `206` 本地分片流式播放 + `.srt/.vtt` 自动挂载与 WebVTT 转换 + `pypdf` 极低 Token 逐页文本抽取 + 数据导出扩展 + 全套隔离 `pytest`。
> * **`T3.1b`**（`Gemini 4 Neon`）：后端多模态低 Token 视觉助教端点 `POST /api/ai/cabin-ask`（集 `dsh-video-storyboard` 42px 对齐编号分镜 + `video-watch-plus` 局部放大防幻觉铁律 + V1.6 专 Skill 专办）+ `desktop_launcher.py` 原生本地选文件桥接（零拷贝）+ 侧边栏第 4 核心入口「学习舱」（视频舱 + `pdfjs-dist` 原生 PDF 舱 + 64×36 帧差去重分镜引擎 + 鼠标框选高清放大 + 折叠式微型伴学助教）。
>
> **L3 审批状态**：✅ **已获项目负责人正式批准**（2026-11-25）。原有 8 张表结构 **0 修改**，100% 兼容历史数据；此 2 张新表同时覆盖 Phase 3 第一棒（本地视频/PDF）与第二棒（网页课净化书签与规则），第二棒无需再改表！

---

## 一、L3 新增 SQLite 表结构（2 张精简表）

在 `app/backend/core/db_manager.py` 的 `SCHEMA_SQL` 与 `INDEX_SQL` 中以 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 幂等追加：

### 表 9：`study_resources`（学习资料与课程库）
```sql
CREATE TABLE IF NOT EXISTS study_resources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER,                             -- 可选关联 study_goals.id（删目标仅置 NULL，绝不删资料）
    resource_type TEXT NOT NULL,                 -- 'video' | 'pdf' | 'web'
    title TEXT NOT NULL,                         -- 展示名称（1~120 字）
    source_path TEXT NOT NULL,                   -- 本地磁盘绝对路径（零拷贝）或网页 http(s) URL
    subtitle_path TEXT NOT NULL DEFAULT '',      -- 仅 video 可选：同目录自动发现或手动指定的 .srt/.vtt 路径
    progress_value REAL NOT NULL DEFAULT 0,      -- video: 上次看到第几秒；pdf: 上次看到第几页(>=1)；web: 访问次数
    total_value REAL NOT NULL DEFAULT 0,         -- video: 总时长秒数；pdf: 总页数；web: 0
    purify_css TEXT NOT NULL DEFAULT '',         -- 仅 web（阶段 2 使用）：自定义 CSS 净化规则
    last_opened_at TEXT,                         -- YYYY-MM-DD HH:MM:SS，最近打开时间
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

### 表 10：`resource_notes`（时间戳 / 页码 / 网页学习笔记）
```sql
CREATE TABLE IF NOT EXISTS resource_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource_id INTEGER NOT NULL,                -- 关联 study_resources.id
    goal_id INTEGER,                             -- 可选冗余关联 study_goals.id（删目标仅置 NULL）
    anchor_type TEXT NOT NULL DEFAULT 'time',    -- 'time' | 'page' | 'web' | 'general'
    anchor_value REAL NOT NULL DEFAULT 0,        -- video 秒数 或 pdf 页码（点笔记秒跳回该锚点）
    anchor_label TEXT NOT NULL DEFAULT '',       -- 格式化展示标签，如 "00:14:32" / "第 42 页"
    content TEXT NOT NULL,                       -- 笔记正文（1~3000 字）
    quote_text TEXT NOT NULL DEFAULT '',         -- 可选：原文摘录（字幕或 PDF 文本，≤ 1000 字）
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

### 新增索引
```sql
CREATE INDEX IF NOT EXISTS idx_resources_type_opened ON study_resources (resource_type, last_opened_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_resources_goal ON study_resources (goal_id);
CREATE INDEX IF NOT EXISTS idx_resource_notes_res ON resource_notes (resource_id, anchor_value ASC, id ASC);
```

### 数据安全与删除保护铁律（`T-05` `BEGIN IMMEDIATE` 单事务）
1. **删除目标（`delete_goal(goal_id)`）**：在既有事务内额外执行：
   * `UPDATE study_resources SET goal_id = NULL WHERE goal_id = ?`
   * `UPDATE resource_notes SET goal_id = NULL WHERE goal_id = ?`
   * **绝不删除用户的课程资料书签与笔记！**
2. **删除资料（`delete_resource(resource_id)`）**：同事务删除 `study_resources` 对应行及其名下 `resource_notes` 行；**绝对不会删除用户硬盘上的原始视频或 PDF 文件！**
3. **文件存在性探测**：读取 `ResourceOut` 时实时轻量检测本地文件是否存在（`file_exists: bool`，`web` 类型恒为 `True`），并统计该资料下的笔记条数 `note_count: int`、关联目标标题 `goal_title: str` 与色标 `goal_color: str`。

---

## 二、`T3.1a` 确定性后端接口（资料库 / 流式播放 / 字幕与 PDF 抽取 / 笔记）

### 2.1 学习资料库 CRUD（`/api/resources`）

* **`GET /api/resources`**
  * 查询参数：`resource_type?: 'video' | 'pdf' | 'web'`、`goal_id?: int`
  * 排序：`COALESCE(last_opened_at, updated_at) DESC, id DESC`
  * 返回 `list[ResourceOut]`：
    ```json
    [
      {
        "id": 1,
        "goal_id": 2,
        "goal_title": "2026 考研数学",
        "goal_color": "#227ead",
        "resource_type": "video",
        "title": "第 03 讲 · 洛必达法则与泰勒展开",
        "source_path": "E:\\Courses\\math_03.mp4",
        "subtitle_path": "E:\\Courses\\math_03.srt",
        "progress_value": 872.5,
        "total_value": 2700.0,
        "purify_css": "",
        "file_exists": true,
        "has_subtitle": true,
        "note_count": 4,
        "last_opened_at": "2026-11-25 22:00:00",
        "created_at": "2026-11-25 21:00:00",
        "updated_at": "2026-11-25 22:00:00"
      }
    ]
    ```

* **`POST /api/resources`**（请求体 `ResourceCreateIn`）：
  * 字段：`resource_type`（`'video' | 'pdf' | 'web'`）、`source_path`（必填，1~1000 字）、`title`（可选，空时本地文件自动取去后缀文件名，网页取 hostname/URL）、`goal_id: int | None = None`、`subtitle_path: str = ""`、`purify_css: str = ""`
  * **智能校验与初始化**：
    * `video`：校验本地文件存在且扩展名在允许白名单（`.mp4` / `.m4v` / `.webm` / `.mov` / `.mkv` / `.ogg`，不区分大小写；不存在或不支持返回 HTTP 400 通俗中文提示）；若 `subtitle_path` 为空，自动扫描同目录同名 `.vtt` → `.srt` → `.zh.vtt` → `.zh.srt`（存在则自动填入）；若用户显式传了 `subtitle_path`，校验存在且为 `.srt` / `.vtt`。
    * `pdf`：校验本地文件存在且后缀为 `.pdf`；尝试用 `pypdf.PdfReader` 自动读取总页数写入 `total_value`（加密或读取异常时安全回退 `0`，不阻断登记），默认 `progress_value = 1`。
    * `web`：校验为 `http://` 或 `https://` 合法 URL（拦截 `javascript:` / `file:` 等协议）。
    * 若传入 `goal_id`，校验目标存在（不存在返回 404 中文提示）。
    * **去重友好**：若完全相同的 `(resource_type, normalized_source_path)` 已登记，更新其 `last_opened_at`（及新传的 `goal_id`/`subtitle_path`/`title` 如非空）并直接返回该条 `ResourceOut`，避免重复添加两份一样的视频/书！

* **`GET /api/resources/{resource_id}`** → `ResourceOut`（不存在 404 中文提示）。

* **`PUT /api/resources/{resource_id}`**（`ResourceUpdateIn`）：
  * 可选局部更新：`title`、`goal_id`（允许显式置 `null` 解绑目标，遵循 `exclude_unset=True`）、`source_path`（用于文件移动后重新定位，重做格式与存在性校验）、`subtitle_path`（传空串表示清除外挂字幕）、`purify_css`、`progress_value`、`total_value`、`touch_opened: bool = False`。
  * 返回更新后的 `ResourceOut`。

* **`PUT /api/resources/{resource_id}/progress`**（高频轻量断点保存专用接口，`ResourceProgressIn`）：
  * 字段：`progress_value: float`（≥ 0）、`total_value?: float | null`（≥ 0，可选同步视频实际时长或 PDF 总页数）。
  * 仅更新 `progress_value`、`total_value`（如有）、`last_opened_at`、`updated_at`，返回 `ResourceOut`。

* **`DELETE /api/resources/{resource_id}`** → `{"deleted": true, "id": resource_id}`（仅删除数据库书签与名下笔记，**严禁删除磁盘原文件**）。

---

### 2.2 本地零拷贝流式播放 & 字幕转 WebVTT & 0 Token 上下文抽取

* **`GET /api/resources/{resource_id}/stream`**
  * **安全铁律**：**只从数据库读取该 `resource_id` 对应的 `source_path`**，严禁接受任何路径查询参数！
  * `resource_type == 'web'` 返回 400 中文提示；本地文件已不存在返回 404：`"硬盘上的原文件未找到（可能已被移动或重命名），请在资料库中重新定位路径。"`。
  * 使用显式 MIME 映射表（规避 Windows 注册表错乱：`.mp4/.m4v -> video/mp4`, `.webm -> video/webm`, `.mov -> video/quicktime`, `.mkv -> video/x-matroska`, `.ogg -> video/ogg`, `.pdf -> application/pdf`），通过 Starlette/FastAPI `FileResponse` 原生支持 **HTTP `206 Partial Content` 分片 Range 请求**与 `Accept-Ranges: bytes`（视频进度条秒拖、大文件零内存飙升）。

* **`GET /api/resources/{resource_id}/subtitle`**
  * 读取 `subtitle_path` 对应的 `.vtt` 或 `.srt` 文件（UTF-8 优先，回退 UTF-8-SIG / GBK），若是 `.srt` 在内存中实时转为标准 `WEBVTT`（将 `00:01:02,340 --> 00:01:05,120` 转为 `00:01:02.340 --> 00:01:05.120` 并补 `WEBVTT\n\n` 头），返回 `Response(media_type="text/vtt; charset=utf-8")`。无字幕或文件缺失返回 404 中文提示。

* **`GET /api/resources/{resource_id}/context`**（0 Token 预处理，供学习舱助教与笔记摘录使用）
  * 查询参数：`at: float = 0`（视频秒数或 PDF 1-based 页码）、`window: float = 90`（视频前后秒数，默认 90，限 10~300；PDF 为前后邻页数，默认 1，限 0~2）
  * 返回 `ResourceContextOut`：
    ```json
    {
      "resource_id": 1,
      "resource_type": "video",
      "at": 872.0,
      "has_text": true,
      "is_scanned_hint": false,
      "source_label": "外挂字幕 13:02 ~ 16:02（共 18 句）",
      "page": null,
      "total_pages": null,
      "text": "这几分钟我们讲洛必达法则的三个前提条件……（硬控 ≤ 1800 字，句末干净截断）",
      "segments": [
        {"start": 782.0, "end": 788.5, "label": "13:02", "text": "这几分钟我们讲洛必达法则的三个前提条件"}
      ]
    }
    ```
  * **视频抽取规则**：解析 `subtitle_path`（`.srt`/`.vtt`），筛选与 `[max(0, at - window), at + window]` 有交集的字幕条（最多 60 条），拼接纯文本硬截断 ≤ `1800` 字（尽量落在标点/换行边界）；无字幕时返回 `has_text=false`, `text=""`, `segments=[]`（绝不报错！）。
  * **PDF 抽取规则**：用 `pypdf.PdfReader` 打开本地 PDF，读取总页数 `total_pages`，将 `page = clamp(int(at or 1), 1, total_pages)`，优先抽取当前页文本，再按 `window`（最多前后各 1 页）补足邻页标注 `[第 X 页]`，总文本硬截断 ≤ `1800` 字；若**当前页抽取出的有效非空白字符数 < 25**，置 `is_scanned_hint = true`（提醒前端：当前页疑似扫描版图片或纯公式，建议开启视觉看图/框选放大！）；加密/损坏 PDF 捕获异常返回 `has_text=false, is_scanned_hint=true` 并在 `source_label` 给出通俗中文说明，绝不抛 500。

---

### 2.3 时间戳 / 页码学习笔记 CRUD（`/api/resources/{resource_id}/notes` & `/api/notes/{note_id}`）

* **`GET /api/resources/{resource_id}/notes`** → `list[ResourceNoteOut]`（按 `anchor_value ASC, id ASC` 排序；资料不存在 404）。
* **`POST /api/resources/{resource_id}/notes`**（`ResourceNoteCreateIn`）：
  * 字段：`content`（必填 1~3000 字）、`anchor_type`（`'time' | 'page' | 'web' | 'general'`，默认按资料类型自动推导）、`anchor_value: float = 0`、`anchor_label: str = ""`（为空时后端自动格式化：`time` 格式化为 `HH:MM:SS` 或 `MM:SS`，`page` 格式化为 `第 N 页`）、`quote_text: str = ""`（≤ 1000 字）。
  * 自动继承资料当前的 `goal_id`，返回 `ResourceNoteOut`。
* **`PUT /api/notes/{note_id}`**（`ResourceNoteUpdateIn`：局部更新 `content` / `anchor_value` / `anchor_label` / `quote_text`）→ `ResourceNoteOut`（不存在 404）。
* **`DELETE /api/notes/{note_id}`** → `{"deleted": true, "id": note_id}`（不存在 404）。

### 2.4 数据导出向后兼容增强
* `GET /api/data/export` 追加 `study_resources` 与 `resource_notes`（继续严禁含明文 `api_key`）。

---

## 三、`T3.1b` 多模态低 Token 学习舱助教契约（供 `T3.1b` 实现）

* **`POST /api/ai/cabin-ask`**（请求体 `AiCabinAskIn`）：
  * 字段：
    * `resource_id: int`（必填）
    * `question: str`（必填 1~2000 字）
    * `mode: Literal['text', 'frame', 'crop', 'storyboard'] = 'text'`
    * `anchor_value: float = 0`（当前秒数或当前页码）
    * `image_data_url: str | None = None`（仅 `frame`/`crop`/`storyboard` 模式传单张 JPEG/PNG `data:image/...;base64,...`，硬限制 `≤ 1.5MB` Base64 字符串，严禁多图轰炸）
    * `cell_manifest: list[AiStoryboardCellIn] = []`（仅 `storyboard` 模式，最多 12 格：`[{index: 1..12, timestamp: float, label: "14:22"}]`）
    * `extra_context: str = ""`（前端已缓存的字幕/笔记摘录补充，可选，硬截断 ≤ 1200 字）
    * `history: list[AiChatMessageIn] = []`（最近最多 4 条，单条 ≤ 500 字，严防历史重复扣费）
  * **严控成本 + 防幻觉铁律**：
    * 强制 `max_tokens = 800`、`timeout = 30.0`、`max_retries = 0`，写入 `llm_call_log`（`feature = "cabin_ask"`）；
    * 自动叠加资料关联目标的 V1.6「专 Skill 专办」激活技能（`_build_goal_skills_prompt(goal_id)`）；
    * System Prompt 固化双仓库防幻觉铁律：
      1. `storyboard` 模式按时间顺序结构化提炼重点，每条标注 `[第X格 MM:SS]`；缩略格内小字看不清**绝不脑补**，直接提示用户点击放大/框选；
      2. 画面清晰文字与字幕冲突时，**以清晰原画文字为准**；无证据处明说未出现。
    * 若带 `image_data_url` 且上游模型返回不支持图片的 `400 / bad_request`，捕获后返回清晰中文 `detail`：`"当前所选模型暂不支持看图，请前往「偏好设置 → 大模型连接」切换支持视觉的模型（如 DeepSeek Vision / Qwen-VL / Gemini / GPT-4o），或关闭“附带画面”改用纯文本模式。"`
  * 返回 `AiCabinAskOut`：
    * `{reply, context_used, mode, latency_ms, total_tokens}`

---

## 四、`T3.1c` 补强契约：全篇课程总结流水线 & 视频×配套 PDF 讲义同屏联动（零 L3 改表）

> **存储策略（0 L3 表结构变更）**：复用既有 `app_settings`（WAL 事务 + 临时库自动隔离）：
> * `cabin.handout_bindings`：JSON 映射 `{"<video_resource_id>": <pdf_resource_id>}`；
> * `cabin.summary.<resource_id>`：单条资料的全篇总结本地持久化缓存 JSON；
> * 在 `resource_service.delete_resource(resource_id)` 删除资料时，自动清理其对应的 `cabin.summary.<resource_id>` 与 `cabin.handout_bindings` 关联项，绝不留孤儿数据。

### 4.1 配套讲义绑定与 PDF 区间 0 Token 文本接口（`routers/resources.py`）

* **`GET /api/resources/{resource_id}/handout`** → `ResourceHandoutOut`：
  * `{resource_id: int, handout_id: int | null, handout: ResourceOut | null}`（视频不存在 404；若绑定目标 PDF 已被删则自动返回 `null`）。
* **`PUT /api/resources/{resource_id}/handout`**（`ResourceHandoutBindIn`: `{"handout_id": int | null}`）：
  * 校验主资料存在且为 `video`（否则 400）；若 `handout_id` 非空，校验目标资料存在且为 `pdf`（否则 400/404）；传 `null` 解绑；返回最新 `ResourceHandoutOut`。
* **`GET /api/resources/{resource_id}/summary`** → `ResourceSummaryCacheOut | null`（存在返回缓存对象，未生成返回 `null`）：
  * `ResourceSummaryCacheOut`: `{resource_id, summary_markdown, span_label, mode_label, context_used, total_tokens, latency_ms, updated_at}`。
* **`DELETE /api/resources/{resource_id}/summary`** → `{"deleted": true, "resource_id": resource_id}`。
* **`GET /api/resources/{resource_id}/pdf-pages-text?start_page=1&end_page=30`** → `PdfPagesTextOut`：
  * 用 `pypdf` 抽取 `[start_page, end_page]`（单次最多 30 页、总字数硬截断 ≤ `6000` 字），按 `[第 X 页]` 标注拼接，同时统计 `scanned_pages: list[int]`（有效字数 < 25 的扫描页页码列表）与 `total_pages`、`extracted_pages`。

### 4.2 全篇课程总结低 Token AI 接口（`routers/ai.py` + `ai_service.py`）

* **`POST /api/ai/cabin-summarize-chunk`**（长视频单段分窗提炼，只读不写库，`max_tokens = 500`）：
  * 请求体 `AiCabinSummarizeChunkIn`：
    * `resource_id: int`、`window_index: int`（1-based）、`total_windows: int`（1~6）、`start_sec: float`、`end_sec: float`、`image_data_url: str | None = None`（单图 ≤ 1.5MB）、`cell_manifest: list[AiStoryboardCellIn] = []`、`handout_resource_id: int | None = None`、`handout_page: int | None = None`、`include_handout: bool = False`。
  * 后端自动抽取 `[start_sec, end_sec]` 字幕（若存在）+ 可选配套讲义当前页文本 + V1.6 目标专属 Skill，提炼该时段 3~6 条带 `[MM:SS]` 时间戳的结构化核心要点。
  * 返回 `AiCabinSummarizeChunkOut`：`{window_index, span_label, chunk_summary, latency_ms, total_tokens}`。

* **`POST /api/ai/cabin-summarize-full`**（全篇总结最终汇总 / 短视频一步总结 / PDF 章节全篇总结，`max_tokens = 1200`，成功后自动落盘本地缓存 `cabin.summary.<resource_id>`）：
  * 请求体 `AiCabinSummarizeFullIn`：
    * `resource_id: int`、`span_label: str = "全片"`、`mode: Literal['video_single', 'video_chunks', 'pdf_range'] = 'video_single'`
    * 视频单窗（≤10 分钟）参数：`image_data_url?: str | null`、`cell_manifest: list[AiStoryboardCellIn] = []`、`start_sec?: float`、`end_sec?: float`
    * 长视频汇总参数：`chunk_summaries: list[str] = []`（每段硬截断 ≤ 1200 字，最多 6 段）
    * PDF 区间参数：`start_page?: int`、`end_page?: int`
    * 配套讲义联动：`handout_resource_id?: int | null`、`handout_page?: int | null`、`include_handout: bool = False`
  * 返回 `ResourceSummaryCacheOut`（含完整结构化 Markdown 总结：`一句话总览` / `带 [MM:SS] 或 第 N 页 锚点的章节重点` / `核心概念与易错红线` / `建议复核或框选放大提示`、总 Token 与耗时）。

