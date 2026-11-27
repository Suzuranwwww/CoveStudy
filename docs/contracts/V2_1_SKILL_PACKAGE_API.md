# CoveStudy V2.1 · Agent Skill 2.0 完整技能包接口强契约（`T4.1a` / `T4.1b` 唯一真源）

> **状态**：已定稿生效（0 L3 数据库改表，100% 向后兼容 V1.6 单文本 Skill 与全部既有 286 项测试）  
> **目标**：让 CoveStudy 完整兼容市面上主流 Agent 平台（Claude Code / Cursor / Antigravity / Open Agent Skills）的多文件 Skill 仓库（如 `KeWang0622/kaogong-skill`），通过**「整包无损安装 + 渐进式按需翻书 + AI 自主工具查阅 + `/斜杠命令`」** 100% 释放复杂学科 Skill 的全部实力，同时死守低 Token 与零本机脚本执行安全红线。

---

## 一、零改表存储架构（`app/data/skills/skill_<id>/`）

1. **数据库表零改动**：复用现有 `ai_skills` 与 `goal_skill_bindings`（`db_manager.py` 保持 `IDENTICAL (0)`）。
   - `ai_skills.instructions` 仍存主纲文本（单文本 Skill 存全文 ≤ 6000 字；完整包 Skill 存 `SKILL.md` 前 6000 字作为向后兼容摘要镜像）。
2. **本地托管目录**：完整包文件统一存放于 `db_manager.get_data_dir() / "skills" / f"skill_{skill_id}"`（动态遵循 `AI_STUDY_DATA_DIR` 保障 pytest 100% 隔离；已被 `.gitignore` 忽略）。
   ```text
   app/data/skills/skill_<id>/
   ├── package.json         # 后端托管元数据（schema_version="2.0", references[], commands[], ignored_scripts[], total_chars）
   ├── SKILL.md             # 未截断完整主纲（上限 30,000 字）
   └── references/...       # 保留相对目录结构（references/、examples/、templates/ 等纯文本 .md/.txt）
   ```
3. **安全与体量硬护栏**：
   - **纯文本零执行**：绝不落盘、绝不执行 `.py` / `.sh` / `.bat` / `.ps1` / `.exe` / `.dll` / `.js` 等脚本或二进制文件；扫描到的脚本相对路径记录于 `ignored_scripts[]` 透明告知用户。
   - **防 ZipSlip & 压缩炸弹**：禁止绝对路径、`..`、盘符与符号链接；ZIP 下载与上传整包上限 **`20 MB`**；单 Skill 包最多收录 **`40`** 份参考文档，单文档上限 **`200 KB`**，整包文本总量上限 **`2 MB`**（2,097,152 字节）。
   - **联动清理与同步**：
     - `delete_skill(skill_id)` 删表后同步 `shutil.rmtree(skill_dir, ignore_errors=True)`；
     - `update_skill(skill_id, {"instructions": ...})` 若该 Skill 存在托管目录，同步覆写 `SKILL.md` 并刷新 `package.json` 的 `root_chars` / `total_chars`。

---

## 二、整包解析与暂存协议（只读预览 → 确认落盘）

为严守「预览接口只读不写盘、用户确认后才落盘」铁律，后端在内存维护轻量暂存表 `_STAGED_BUNDLES`（最多缓存 16 份、TTL 30 分钟、线程安全锁）：

1. **GitHub 仓库整包拉取（`POST /api/skills/fetch-git`）**：
   - 当识别到 GitHub 仓库/目录链接（`https://github.com/owner/repo(.git)`、`git clone ...`、`github:owner/repo`、`tree/<branch>/<subpath>`）时：
     - **优先整包拉取**：请求 `https://github.com/{owner}/{repo}/archive/refs/heads/{branch}.zip`（未指定分支时依次尝试 `main` → `master`），走受限 HTTP/1.1 + 逐跳 SSRF 拦截 + 25s 超时 + 20MB 读限（绕开 GitHub API 60 次/小时限流）；
     - 复用纯内存 `_parse_zip_bundle()` 引擎扫描仓库全部 Skill 包；
     - **平滑回退**：若归档返回非 200（或粘贴的是单个 `blob`/`raw`/直链 `.md` 文件），回退既有单文件拉取逻辑，保证旧版全部行为与单测 100% 通过。
2. **本地 `.zip` 整包解析（`POST /api/skills/parse-file`）**：
   - `.zip` 文件上限放宽至 **`20 MB`**（单文本 `.md/.txt/.json` 维持 `5 MB`）。
   - 自动发现包内所有符合规范的 Skill 根：
     - 扫描所有 `SKILL.md`（不区分大小写，忽略 `__MACOSX/`、`.git/`、`node_modules/`、`tests/`、`dist/`），优先匹配 `skills/<slug>/SKILL.md`、`skill/SKILL.md`、根目录 `SKILL.md`；
     - 对每个发现的 Skill 根目录：
       - 读取完整 `SKILL.md`（提取 frontmatter `name` / `description`，若缺失回退 `.claude-plugin/plugin.json` 或首个一级标题）；
       - 收集该 Skill 根目录下的 `references/`、`examples/`、`templates/`（及同级其余 `.md`/`.txt` 子资料）作为参考文件列表，解析每份文件的标题与 `SKILL.md` 路由表中的触发描述 `hint`（例如解析 `| [references/xingce.md](references/xingce.md) | 行测政治理论、常识… |`）；
       - 收集 `<skill_root>/commands/*.md` 或仓库根级 `commands/*.md`（单 Skill 或命令名前缀匹配时）作为斜杠命令清单，提取命令名（去 `.md` 后缀，如 `kaogong-xingce`）、frontmatter `description`、正文模板与引用的 `preferred_references`；
       - 收集跳过未解包的脚本路径到 `ignored_scripts[]`；
       - 为每个发现的 Skill 分配唯一 `bundle_token` 存入内存暂存表。
     - 若包内仅含普通 `.md/.txt`（无 `references/` 与 `commands/` 且单文件），维持原有轻量单文本预览（`is_bundle=False`）。

---

## 三、Pydantic / TypeScript 强契约模型（1:1 对齐）

### 3.1 新增辅助模型
```python
class SkillReferenceMetaOut(BaseModel):
    path: str                    # 相对路径，如 "references/xingce.md"
    title: str = ""              # 首行 H1 标题或文件名
    hint: str = ""               # 从 SKILL.md 路由表提取的触发场景说明
    chars: int = 0               # 字符数

class SkillCommandSummaryOut(BaseModel):
    name: str                    # 命令名（不含前导 /），如 "kaogong-xingce"
    description: str = ""        # 一句话用途说明

class SkillCommandDetailOut(SkillCommandSummaryOut):
    template: str = ""           # 命令 Markdown 正文模板
    preferred_references: list[str] = Field(default_factory=list)

class SkillCandidateOut(BaseModel):
    subpath: str = ""            # 仓库内所在目录，如 "skills/kaogong"
    name: str
    description: str = ""
    instructions: str            # 预览正文（≤ 6000 字）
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
```

### 3.2 扩展既有模型（全量带默认值，零破坏旧客户端）
- **`SkillOut`** 追加：
  - `is_bundle: bool = False`
  - `reference_count: int = 0`
  - `command_count: int = 0`
  - `total_package_chars: int = 0`
  - `commands: list[SkillCommandSummaryOut] = Field(default_factory=list)`
- **`SkillCreateIn`** 追加：
  - `bundle_token: str = Field(default="", max_length=80)`（非空时从内存暂存区落地完整包到 `app/data/skills/skill_<id>/`）
- **`SkillPreviewOut`** 追加：
  - `is_bundle: bool = False`
  - `bundle_token: str = ""`
  - `reference_files: list[SkillReferenceMetaOut] = Field(default_factory=list)`
  - `commands: list[SkillCommandSummaryOut] = Field(default_factory=list)`
  - `ignored_scripts: list[str] = Field(default_factory=list)`
  - `total_package_chars: int = 0`
  - `discovered_skills: list[SkillCandidateOut] = Field(default_factory=list)`（默认展示第 1 个为主预览；多 Skill 仓库时包含全部候选供前端勾选批量安装）
- **`AiChatOut`** 追加：
  - `skill_references_used: list[str] = Field(default_factory=list)`（本次回复实际预加载或 AI 自主翻阅的参考文件相对路径）
  - `active_command: str = ""`（若本次消息触发了 Skill 斜杠命令，返回命中命令名如 `"kaogong-xingce"`）

### 3.3 新增只读浏览接口（`routers/skills.py`）
- **`GET /api/skills/{skill_id}/files`** → `SkillPackageFilesOut`：
  - 返回 `{ skill_id, is_bundle, root_chars, total_chars, references: SkillReferenceMetaOut[], commands: SkillCommandDetailOut[], ignored_scripts: str[] }`；Skill 不存在返回 404。
- **`GET /api/skills/{skill_id}/files/content?path=references/xingce.md`** → `SkillFileContentOut`：
  - 返回 `{ path, title, chars, content }`；`path="SKILL.md"` 返回完整未截断主纲；严格校验路径落在 `skill_<id>/` 内部，越界或不存在返回 400 / 404 中文提示。

---

## 四、AI 运行时满血调度协议（`ai_service.py`）

1. **主纲无损注入**：
   - 旧单文本 Skill：保持原 `1,800` 字注入上限（旧单测零破坏）。
   - 完整包 Skill（`is_bundle=True`）：主 `SKILL.md` 注入上限提升至 **`8,000` 字**（完整容纳 `kaogong/SKILL.md`），并在其后附带精简的「知识库参考目录（路径 + 标题 + 触发场景）」与「可用工作模式命令清单」。
2. **`/斜杠命令` 自动展开（`POST /api/ai/chat`）**：
   - 检测用户消息是否以 `/<cmd_name>` 开头（正则 `^/([a-zA-Z0-9_-]+)(?:\s+(.*))?$`），若命中当前目标已激活 Skill 的 `commands[]`：
     - 将命令模板中的 `$ARGUMENTS` 替换为后续参数文本（无参数则填 `（用户未附具体参数，请按命令规范引导启动）`），作为本次用户意图送给模型；
     - 自动把该命令关联的 `preferred_references` 加入必读预加载列表。
3. **双轨渐进式按需翻书（低 Token + 100% 实力）**：
   - **轨道 A（零延迟本地智能路由 · 覆盖 `chat` / `cabin-ask` / `cabin-summarize` / `live-summarize` / `generate-flashcards`）**：
     - 根据命令命中 + 用户输入 + 最近 2 条对话历史，对当前激活完整包 Skill 的所有 `references/` 按「路由表 `hint` 命中 + 标题命中 + 文件名/关键词匹配」打分；
     - 仅当明确命中（得分 > 0）时，按需注入 Top **1~2** 份最相关参考文档（`chat` 总上限 `14,000` 字，其余端点 `6,000` 字）；未命中任何具体子模块时**绝不乱塞参考书**（0 浪费 Token！）。
   - **轨道 B（真 Agent 自主翻书 Tool Calling · `POST /api/ai/chat` 专属）**：
     - 当目标下存在带 `references/` 的激活完整包 Skill 时，为模型挂载只读工具 `read_skill_reference(path, skill_id?)`；
     - 最多执行 **2 轮**自动工具回调，严格白名单校验 `skill_id` 属于当前目标激活 Skill 且 `path` 属于其 `references/`；单次返回文本上限 `12,000` 字；累加全部轮次 `total_tokens` 记入 `llm_call_log`；
     - **优雅降级**：若上游模型返回不支持 `tools` / `function calling` 的 400/422/501 错误，静默剥离 `tools` 并以轨道 A 结果重试 1 次，确保全厂商模型永不报错。
4. **完整包伴学上下文与输出额度保护（仅在命中完整包 Skill 时生效）**：
   - 存在激活完整包 Skill 时，`chat()` 历史窗口放宽至最近 `8` 条、单条历史上限 `1,800` 字、当前用户消息上限 `4,000` 字，输出 `max_tokens` 提升至 `2,200`（防止申论批改、行测四选项逐项解析中途截断）；
   - 未启用完整包 Skill 时，全部阈值维持原值（`6` 条 / `600` 字 / `800` tokens），既有单测 100% 零破坏。
5. **透明反馈**：
   - `AiChatOut.skill_references_used` 返回本次实际加载与 AI 自主翻阅的去重参考文件清单；`context_used` 追加 `· 已翻阅参考：<文件名列表>`（若触发命令则追加 `· 模式 /<command>`）。
