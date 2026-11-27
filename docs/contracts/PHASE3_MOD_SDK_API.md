# Phase 3 · 第三棒强契约：开源 MOD / 插件生态与 SDK v1.0（`T3.3a` / `T3.3b`）

> **状态**：主脑已定稿（基线：`v4_p3_web_dock`）  
> **核心理念**：保持内核极简（核心侧栏严守 `≤ 4` 项，开箱 `0` 冗余入口），通过 **零 L3 改表、零任意 Python/EXE 执行、强沙箱 `iframe` + 显式权限 `postMessage` 桥接** 的纯前端 Web MOD 机制，让开源社区能够安全、零门槛地为 `AI Study Core` 扩展学习工具（如闪卡复盘、单词本、错题统计、白噪音面板等）。

---

## 一、架构红线与安全模型（必须 100% 遵守）

1. **零 L3 改表**：绝不修改 `app/backend/core/db_manager.py` 表结构。
   - 已启用 MOD ID 列表存储在 `app_settings["plugins.enabled_ids"]`（JSON 字符串数组，如 `["official-flashcards"]`）；
   - 各 MOD 的独立隔离存储落在 `app_settings["plugins.storage.<mod_id>"]`（JSON 对象，SDK v1.1 单 MOD 上限 `2 MB` / `2097152` UTF-8 字节）。
2. **目录约定（红线 `N-01`：严禁向前端或接口返回本机绝对盘符/用户名路径）**：
   - **用户运行时 MOD 目录**：`db_manager.get_data_dir() / "plugins" / "<mod_id>/"`（对外展示相对标签 `"data/plugins"`，已被 `.gitignore` 忽略）；
   - **内置官方示例模板目录**：`APP_DIR / "plugins_bundled" / "<mod_id>/"`（随开源仓库分发；用户点击「一键安装示例」时，后端将其只读复制到 `get_data_dir() / "plugins" / "<mod_id>/"`；卸载时只删用户目录，绝不碰模板目录）。
3. **纯 Web 静态资产 + 零任意代码执行**：
   - 允许的静态文件扩展名白名单：
     `.json`、`.html`、`.htm`、`.js`、`.mjs`、`.css`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.woff`、`.woff2`、`.ttf`、`.txt`、`.md`；
   - 严禁上传或提供任何可执行/脚本文件（`.py` / `.exe` / `.dll` / `.bat` / `.cmd` / `.ps1` / `.sh` / `.vbs` / `.msi` 等），遇到即拒收并返回通俗中文错误。
4. **双层浏览器沙箱（Defense in Depth）**：
   - 前端宿主持有 `<iframe sandbox="allow-scripts" ...>`（**严禁加 `allow-same-origin`、`allow-top-navigation`、`allow-popups`**），使 MOD 运行在不透明源 `null` 下，无法访问宿主 `window.parent`、`localStorage`、`cookie` 或直连 `/api/*`；
   - 后端资产接口 `GET /api/plugins/{mod_id}/assets/{asset_path:path}` 必须附加防外泄 HTTP 响应头：
     - `Content-Security-Policy`：锁定 `default-src 'none'`、`connect-src 'none'`、`object-src 'none'`、`base-uri 'none'`、`form-action 'none'`，并将 `script-src` / `style-src` / `img-src` / `font-src` / `media-src` 严格限定在当前 `{mod_id}` 资产前缀（同时兼容运行态 `origin` 与开发态 `http://127.0.0.1:5173` / `http://localhost:5173`）及 `'unsafe-inline'` / `data:` / `blob:`；**100% 杜绝第三方 MOD 向外网回传用户学习数据**；
     - `Access-Control-Allow-Origin: *`（仅限此纯静态 GET 资产路由，兼容不透明源 `null` 加载 ES Module）；
     - `X-Content-Type-Options: nosniff`；
     - `Cache-Control: no-store`（方便 MOD 开发者本地修改后刷新即生效）。
5. **最小权限声明**：所有权限必须在 `manifest.json` 的 `permissions` 数组中显式声明；前端设置页在启用前以中文徽章向用户明示，宿主 `postMessage` 桥接器对每次调用做强制权限核验。
   - **SDK v1.1 唯一允许的 8 个权限标识**（v1.0 基础 6 项 + v1.1 扩展 2 项，详见第六节）：
     - `"theme"`：接收宿主设计令牌 CSS 变量（自动适配暖纸/极简/静谧暗色与自定义强调色）
     - `"storage"`：读写本 MOD 独立的 KV 存储（上限 `2 MB`）
     - `"read:goals"`：只读获取学习目标与任务列表
     - `"read:reflections"`：只读获取认知卡 / 复盘小结列表
     - `"read:notes"`：只读获取学习舱资料摘要与锚点笔记（**自动脱敏，不含本机磁盘绝对路径**）
     - `"write:toast"`：在宿主顶部弹出简短轻提示（限 120 字以内）
     - `"clipboard:write"`：通过宿主向系统剪贴板写入文本（限 32000 字）
     - `"ai:flashcards"`：请求宿主发起 `POST /api/ai/generate-flashcards` 原子拆卡（**每次调用须经宿主弹窗由用户明确点击确认，绝不静默消耗 Token**）
   - **明确禁止且永不暴露**：任何 `api_key` / LLM 设置、任意文件读写、静默消耗 AI Token、删除用户核心数据。

---

## 二、`manifest.json` 强契约

每个 MOD 目录根下必须存在合法 UTF-8 JSON 文件 `manifest.json`：

```json
{
  "id": "official-flashcards",
  "name": "闪卡复盘",
  "version": "1.0.0",
  "description": "将学习舱笔记与认知卡转为间隔重复闪卡，支持自建卡片与暗色皮肤无缝适配。",
  "author": "AI Study Core",
  "entry": "index.html",
  "icon": "layers",
  "permissions": ["theme", "storage", "read:goals", "read:reflections", "read:notes", "write:toast"],
  "min_app_version": "1.6.0"
}
```

### 字段校验规则
- `id`：必填，匹配正则 `^[a-z0-9][a-z0-9_-]{1,47}$`（2~48 位小写字母、数字、`-`、`_`，首字符须为字母或数字），且**不得**属于保留字集合 `{"home", "goals", "copilot", "cabin", "settings", "install-sample", "import-zip", "assets", "storage", "system", "core"}`；目录名必须与 `manifest.id` 一致。
- `name`：必填，非空字符串，`1..40` 字。
- `version`：必填，非空字符串，`1..24` 字（推荐 SemVer 如 `1.0.0`）。
- `description`：可选，默认 `""`，最长 `200` 字。
- `author`：可选，默认 `"社区贡献者"`，最长 `60` 字。
- `entry`：可选，默认 `"index.html"`；必须是相对路径（禁止 `/`、`\`、`..`、驱动器前缀），扩展名必须为 `.html` 或 `.htm`，且目标文件必须真实存在于本 MOD 目录内。
- `icon`：可选，默认 `"puzzle"`；允许的 Lucide 图标名白名单：`{"puzzle", "layers", "book-open", "brain", "sparkles", "timer", "cards", "compass", "wrench", "flask"}`（非法值自动回落 `"puzzle"`，绝不报错）。
- `permissions`：可选，默认 `["theme"]`；若含未知权限标识，必须判为清单校验失败并给出中文提示（严禁静默忽略未知权限）。
- `min_app_version`：可选，默认 `""`，最长 `24` 字。
- **容错铁律**：若用户手动放入的某个目录缺少 `manifest.json`、JSON 损坏、`id` 与目录名不符、入口文件缺失或权限非法，`GET /api/plugins` **绝不 500**，而是返回该条目并标记 `valid: false`、`enabled: false` 与通俗中文 `error`。

---

## 三、后端 REST API 契约（`T3.3a` 交付，路由前缀 `/api/plugins`）

> **路由注册顺序铁律**：静态路由（`/install-sample`、`/import-zip`）必须注册在 `/{mod_id}` 之前！

### 3.1 数据模型（`app/backend/schemas.py` ↔ `app/frontend/src/types/api.ts` 1:1 严格对齐）

```python
PluginPermission = Literal[
    "theme",
    "storage",
    "read:goals",
    "read:reflections",
    "read:notes",
    "write:toast",
]

class PluginInfoOut(BaseModel):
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
    entry_url: str = ""          # 有效且已启用或可访问时为 "/api/plugins/{id}/assets/{entry}"
    file_count: int = 0
    size_kb: float = 0.0

class BundledSampleOut(BaseModel):
    id: str
    name: str
    version: str
    description: str
    author: str
    icon: str
    permissions: list[str]
    installed: bool = False

class PluginListOut(BaseModel):
    plugins_dir_label: str = "data/plugins"
    plugins: list[PluginInfoOut] = Field(default_factory=list)
    bundled_samples: list[BundledSampleOut] = Field(default_factory=list)

class PluginInstallSampleIn(BaseModel):
    sample_id: str = Field(default="official-flashcards", min_length=2, max_length=48)
    enable: bool = True
    overwrite: bool = False

class PluginEnabledIn(BaseModel):
    enabled: bool

class PluginDeleteOut(BaseModel):
    deleted: bool = True
    id: str
    cleared_storage: bool = False

class PluginStorageOut(BaseModel):
    mod_id: str
    data: dict[str, Any] = Field(default_factory=dict)
    size_bytes: int = 0

class PluginStorageUpdateIn(BaseModel):
    data: dict[str, Any] = Field(default_factory=dict)
```

### 3.2 端点清单（9 个端点）

| 方法与路径 | 说明 | 状态码与关键语义 |
| :--- | :--- | :--- |
| `GET /api/plugins` | 扫描用户 MOD 目录与内置示例模板 | 返回 `PluginListOut`；按已启用优先、再按 `id` 升序排列；损坏目录返回 `valid=False` 不抛 500 |
| `POST /api/plugins/install-sample` | 一键安装内置官方示例 MOD | `sample_id` 默认 `official-flashcards`；不存在返回 `404`；已存在且 `overwrite=false` 返回 `409`；成功后返回 `PluginInfoOut` |
| `POST /api/plugins/import-zip` | 上传安装 `.zip` 社区 MOD 包 | `multipart/form-data` 字段 `file` + 可选查询参数 `?enable=true&overwrite=false`；大小 `≤ 5 MB`、文件数 `≤ 100`、解压总大小 `≤ 15 MB`、严拦 ZipSlip/符号链接/可执行后缀；支持平铺根或单层包裹目录；同 ID 已存在且 `overwrite=false` 返回 `409`；成功返回 `PluginInfoOut` |
| `GET /api/plugins/{mod_id}` | 获取单个已安装 MOD 详情 | `mod_id` 非法 `400`，不存在 `404` |
| `PUT /api/plugins/{mod_id}/enabled` | 启用或停用 MOD | 若 `enabled=true` 但 MOD `valid=false`，返回 `400` 禁止启用；持久化到 `app_settings["plugins.enabled_ids"]`；返回最新 `PluginInfoOut` |
| `DELETE /api/plugins/{mod_id}` | 卸载 MOD（可选 `?clear_storage=false`） | 仅删除用户 `plugins/<mod_id>` 目录并移出 `enabled_ids`；`clear_storage=true` 时清空 `plugins.storage.<mod_id>`；绝不触碰 `plugins_bundled/` |
| `GET /api/plugins/{mod_id}/storage` | 读取单 MOD 隔离 KV 存储 | 不存在返回 `404`；返回 `PluginStorageOut` |
| `PUT /api/plugins/{mod_id}/storage` | 写入单 MOD 隔离 KV 存储 | 不存在返回 `404`；未启用返回 `403`；序列化后超 `262144` 字节（`256 KB`）返回 `400`；返回最新 `PluginStorageOut` |
| `GET /api/plugins/{mod_id}/assets/{asset_path:path}` | 沙箱托管 MOD 静态资产 | 仅允许**有效且已启用** MOD 访问（未安装 `404`、清单无效 `400`、未启用 `403`）；严格路径穿越拦截 + 后缀白名单 + 安全 CSP + `Access-Control-Allow-Origin: *` + `X-Content-Type-Options: nosniff` + `Cache-Control: no-store` |

---

## 四、前端宿主与 `postMessage` SDK v1.0 桥接协议（`T3.3b` 交付）

### 4.1 宿主渲染与反臃肿界面纪律
1. **侧边栏守 4 项（反臃肿铁律）**：
   - 核心 4 项（首页 / 目标与计划 / AI 伴学 / 学习舱）顺序与样式 100% 保持不变；
   - **当且仅当**用户启用了至少 1 个合法 MOD（`enabledPlugins.length > 0`）时，在核心 4 项下方以极细分隔线与 `扩展` 微标题展示已启用 MOD 入口；若 `0` 个 MOD 启用，侧边栏与当前完全一致。
2. **设置中心第 5 页签「扩展 MOD」（`SettingsModal.tsx`）**：
   - 新增 `SettingsTabId` 值 `'plugins'`；
   - 展示官方示例 MOD「一键安装并启用」引导卡、`.zip` 导入按钮、「重新扫描本地目录」按钮、相对目录提示（`data/plugins`）、已安装 MOD 列表（名称/版本/作者/权限中文徽章/体积/启用开关/直接打开/卸载确认，若 `valid=false` 清晰展示排查原因）。
3. **沙箱宿主容器 `PluginHostView.tsx`**：
   - 顶部紧凑工具条（MOD 名称、版本号、权限胶囊、刷新按钮、前往设置按钮）；
   - 主体 `<iframe sandbox="allow-scripts" src={plugin.entry_url} ... />`；
   - 仅接受 `event.source === iframeRef.current?.contentWindow` 且 `data.channel === 'ai-study-mod'` 的消息。

### 4.2 `postMessage` SDK v1.0 协议

**MOD → 宿主（请求）**：
```ts
interface ModBridgeRequest {
  channel: 'ai-study-mod';
  version: '1.0';
  requestId: string;
  action:
    | 'ready'
    | 'getTheme'
    | 'storage.get'
    | 'storage.set'
    | 'goals.list'
    | 'reflections.list'
    | 'notes.list'
    | 'toast.show';
  payload?: Record<string, unknown>;
}
```

**宿主 → MOD（响应 & 主动推送）**：
```ts
// 1. 请求响应
interface ModBridgeResponse {
  channel: 'ai-study-mod';
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

// 2. 宿主主动推送主题变化（MOD 加载后与每次切换皮肤/强调色时自动广播）
interface ModThemePush {
  channel: 'ai-study-mod';
  type: 'theme-change';
  theme: string;
  density: string;
  vars: Record<string, string>; // 完整 CSS 变量表（--bg-app / --bg-surface / --text-primary / --accent 等）
}
```

### 4.3 权限校验矩阵

| `action` | 所需 `manifest.permissions` | 宿主行为 |
| :--- | :--- | :--- |
| `ready` / `getTheme` | 无需或 `"theme"` | 立即回传当前解析后的 CSS 变量表 + 主题名 + 密度 |
| `storage.get` | `"storage"` | 调用 `GET /api/plugins/{mod_id}/storage` 并回传 `data` |
| `storage.set` | `"storage"` | 调用 `PUT /api/plugins/{mod_id}/storage` 保存 `payload.data` |
| `goals.list` | `"read:goals"` | 调用 `GET /api/goals` 返回脱敏目标与任务摘要 |
| `reflections.list` | `"read:reflections"` | 调用 `GET /api/reflections` 返回认知卡/复盘列表 |
| `notes.list` | `"read:notes"` | 调用 `GET /api/resources` + 各资料笔记，**剔除 `file_path` 磁盘绝对路径**后回传 |
| `toast.show` | `"write:toast"` | 校验文本 `≤ 120` 字后调用宿主 `showToast` |

---

## 五、官方示例 MOD：「闪卡复盘」（`app/plugins_bundled/official-flashcards/`）

- `T3.3a` 放置最小合法骨架（`manifest.json` + 极简 `index.html`）以供后端一键安装与单测全绿；
- `T3.3b` 升级为完整、实用、零硬编码色值、零外链 CDN、零 Emoji 的商业级学习工具：
  1. 自动接收宿主 CSS 令牌，完美适配暖纸 / 极简 / 静谧暗色三套主题；
  2. 一键同步用户的真实 **认知卡（`read:reflections`）** 与 **学习舱笔记（`read:notes`）** 生成复习卡组，也支持在 MOD 内自建自定义问答闪卡；
  3. 内置轻量化间隔重复算法（不认识 / 模糊 / 已掌握三档排期），复习进度持久化在 `storage` 中；
  4. 附带键盘快捷键（`Space` 翻面、`1 / 2 / 3` 评分），真正能用于日常背诵与考前复盘；
  5. 配套编写开源文档 `docs/MOD_SDK_GUIDE.md`（目录结构、清单规范、SDK 桥接示例、安全规则与打包发布指引）。

---

## 六、SDK v1.1 修订与「闪卡复盘 2.0」升级契约（`T3.3c` / `T3.3d`）

> **升级动机（实机反馈驱动）**：实测发现将 1 小时课程总结整篇塞入单张闪卡违背「最小信息原则」，不适合高效记忆；同时短小原子闪卡数量增多后需要多卡组分类（如四级英语、考公·资料分析、考公·数量关系、考公·常识）与更大本地存储空间，并提供「0 Token 复制给外部免费 Agent 制卡 + 软件内 API 明示授权一键拆卡」双通道。

### 6.1 后端与 SDK v1.1 扩展（`T3.3c` 交付，0 L3 改表）

1. **单 MOD 隔离存储上限升级**：
   - `MAX_STORAGE_BYTES` 由 `262144`（256 KB）提升至 **`2097152`（2 MB）**，足以本地流畅承载 `4,500+` 张短小原子闪卡与完整间隔重复排期（仍落盘于 `app_settings["plugins.storage.<mod_id>"]`，零 L3 改表）。
2. **SDK v1.1 新增 2 项白名单权限（共 8 项）**：
   - `"clipboard:write"`：允许 MOD 通过宿主安全写入系统剪贴板（用于「一键复制制卡提示词给外部免费 Agent / WorkBuddy / Trae」，规避不透明沙箱源 `navigator.clipboard` 受限，上限 `32000` 字）；
   - `"ai:flashcards"`：允许 MOD 请求宿主调用内置 `POST /api/ai/generate-flashcards` 拆卡（**安全铁律：宿主侧必须弹出明示的「确认调用 API（展示源文本字数与目标张数）」横幅/确认框，用户点击确认后才发起真实 API 调用，绝不允许任何 MOD 静默消耗 Token！**）。
3. **新增结构化 AI 拆卡端点：`POST /api/ai/generate-flashcards`**（`app/backend/routers/ai.py` + `ai_service.py` + `schemas.py`）：
   - **请求模型 `AiFlashcardsGenerateIn`**：
     ```python
     FlashcardStyle = Literal["mixed", "qa", "choice"]

     class AiFlashcardsGenerateIn(BaseModel):
         source_text: str = Field(..., min_length=10, max_length=10000)
         deck_name: str = Field(default="", max_length=60)
         card_style: FlashcardStyle = "mixed"
         max_cards: int = Field(default=12, ge=3, le=30)
         goal_id: int | None = None
         thinking_effort: ReasoningEffortLevel | None = None
     ```
   - **响应模型 `AiFlashcardsGenerateOut`**：
     ```python
     FlashcardType = Literal["qa", "choice"]

     class GeneratedFlashcardItem(BaseModel):
         type: FlashcardType = "qa"
         front: str
         back: str
         options: list[str] = Field(default_factory=list)   # choice 类型为 2~4 个简短选项；qa 类型为空列表
         answer_index: int | None = None                    # choice 类型为 0..len(options)-1；qa 类型为 None
         hint: str = ""
         tag: str = ""

     class AiFlashcardsGenerateOut(BaseModel):
         cards: list[GeneratedFlashcardItem]
         total_tokens: int = 0
         latency_ms: int = 0
     ```
   - **核心提炼原则（后端 System Prompt 强制执行）**：
     - 严格遵循「最小信息原则」：每张卡只考 **1 个最小独立知识点**（1 个公式 / 1 个常识 / 1 个解题套路 / 1 个单词或语法点），彻底剔除课程废话与寒暄；
     - `front` 简短精炼（提示词约束 `≤ 60` 字，后端硬截断 `≤ 120` 字），`back` 直给结论/公式/秒杀解析（提示词约束 `≤ 120` 字，后端硬截断 `≤ 240` 字），`hint` 助记线索 `≤ 60` 字，`tag` `≤ 24` 字；
     - 若模型输出的 `choice` 卡片缺少有效 2~4 个选项或 `answer_index` 越界，后端自动容错降级为 `qa` 卡，绝不崩溃；
     - `FEATURE_MAX_TOKENS["flashcards_generate"] = 1800`，写入 `llm_call_log` 透明计费，支持绑定 `goal_id` 时注入 V1.6 专 Skill。

### 6.2 宿主桥接 v1.1 与「闪卡复盘 2.0」卡牌桌游化升级（`T3.3d` 交付）

1. **宿主桥接新增 2 个 Action（`PluginHostView.tsx`）**：
   - `clipboard.write`（需 `"clipboard:write"`）：接收 `{ text }`（上限 `32000` 字），由宿主写入系统剪贴板并返回 `{ copied: true }`；
   - `ai.generateFlashcards`（需 `"ai:flashcards"`）：宿主先弹出明示确认层展示源文本字数、目标卡组、预计张数与题型，用户点击「确认调用 API 拆卡」后才请求 `POST /api/ai/generate-flashcards` 并将结果返回 MOD（用户点取消返回 `ok: false, error: "已取消 API 拆卡"`）。
2. **官方示例 MOD `official-flashcards` 升至 `2.0.0`（游戏卡牌桌台体验）**：
   - **实体卡组架（左侧）**：支持自由新建卡组与二级分类（例如 `四级英语`、`考公 / 资料分析`、`考公 / 数量关系`、`考公 / 常识`），每个卡组呈层叠牌盒样式，展示待复习数与总卡数，支持重命名、删卡组、单卡组 JSON 导出/分享；
   - **桌台实体抽牌堆 + 3D 翻面动画（右侧）**：选中左侧卡组后，在旁侧铺开该卡组的层叠实体牌堆（Draw Pile），点牌堆顶牌或按 `Space` 抽出一张进入桌面，支持真实 CSS 3D `rotateY(180deg)` 翻面特效（兼顾 `prefers-reduced-motion`）与打分后收牌切下一张的流畅过渡；
   - **双卡型支持**：既支持简洁「问答卡（公式/单词/思路）」，也支持「选择题 / 完形填空卡（2~4 选项，点击或按 `A/B/C/D` 实时判对错再翻面看解析）」；
   - **双通道「制卡工坊」（省 Token 优先）**：
     - **0 Token 通道（强推）**：挑选本地长笔记/认知卡或粘贴任意讲义 → 一键复制专用结构化制卡提示词发给 WorkBuddy / Trae / 网页免费 AI → 粘贴返回的 JSON 或 `Q:/A:` 文本（或导入 `.json` 卡包）→ 预览勾选一键入指定卡组；
     - **内置 API 一键拆卡通道**：对本地长笔记/认知卡或粘贴文本点「用内置 API 一键拆成短闪卡」→ 经宿主确认后自动拆出多张原子短卡 → 预览删改后批量入卡组；
     - **智能同步防塞长文**：读取本地笔记/认知卡时自动区分「短卡素材（≤ 180 字可直接入卡）」与「长讲义素材（> 180 字引导走 0 Token 外链或 API 拆卡，绝不再把 1 小时课程塞进 1 张卡！）」。

