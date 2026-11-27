# AI Study Core MOD 插件开发指南（SDK v1.1）

> 面向开源社区的轻量级扩展开发手册：用纯 HTML / CSS / JavaScript，在强沙箱安全边界内为 **AI Study Core** 打造与三套主题无缝融合的学习工具。

---

## 一、设计理念与安全沙箱边界

AI Study Core 坚持「核心极简、扩展克制、数据主权 100% 归属本机」的架构原则：

1. **核心侧栏反臃肿**：主应用侧边栏核心入口恒定为 4 项（首页 / 目标与计划 / AI 伴学 / 学习舱）。当用户未启用任何 MOD 时，界面零冗余；启用后，MOD 按需出现在独立的「扩展」微分组中。
2. **纯 Web 静态资产、零任意代码执行**：MOD 仅包含前端静态资源（HTML / CSS / JS / SVG / 图片 / 字体等），不允许携带 `.py`、`.exe`、`.dll`、`.bat`、`.ps1`、`.sh` 等任何本机可执行文件，也无需改动后端 SQLite 表结构。
3. **双层浏览器沙箱（Defense in Depth）**：
   - **DOM 与同源隔离**：宿主使用 `<iframe sandbox="allow-scripts">` 托管 MOD（严格不授予 `allow-same-origin`、`allow-top-navigation`、`allow-popups`）。MOD 运行在不透明源 `null` 下，无法读取宿主页 DOM、`window.parent`、`localStorage`、`cookie` 或直连 `/api/*`。
   - **网络与外泄封锁（CSP）**：后端资产接口 `/api/plugins/{mod_id}/assets/*` 强制下发 `Content-Security-Policy`：锁定 `default-src 'none'`、`connect-src 'none'`、`object-src 'none'`、`base-uri 'none'`、`form-action 'none'`，静态资源只允许来自当前 MOD 自身路径前缀。任何外部 CDN、`fetch` 外网回传都会被浏览器直接拦截。
4. **最小权限透明授权与显式确认铁律**：MOD 只能在 `manifest.json` 的 `permissions` 字段中申请 SDK v1.1 白名单内的 8 项权限；所有权限会在设置中心以中文徽章向用户明示，宿主桥接器在每次 `postMessage` 调用时强制复核。对于涉及消耗大模型 Token 的 `ai:flashcards` 能力，宿主会强制弹出「API 拆卡授权确认浮层」展示源文本字数、目标卡组、预计张数与题型，**必须由用户明确点击确认后才发起真实请求**。
5. **永不暴露的禁区**：大模型 `api_key`、任意本机磁盘路径与文件读写、静默消耗 AI Token、删除用户核心学习数据，均永久不对 MOD 开放。

---

## 二、快速起步：3 分钟创建你的第一个 MOD

### 2.1 目录结构

本地运行时 MOD 存放在 `app/data/plugins/<mod_id>/`（已被 `.gitignore` 忽略），目录名必须与 `manifest.json` 中的 `id` 完全一致：

```text
app/data/plugins/my-study-timer/
├── manifest.json     # 必填：MOD 元数据与权限清单
├── index.html        # 入口页面（支持相对路径引入同目录资源）
├── style.css         # 样式表（消费宿主广播的 CSS 设计令牌）
└── app.js            # 逻辑脚本（通过 postMessage SDK v1.1 与宿主通信）
```

> 推荐直接参考仓库内置官方示例：`app/plugins_bundled/official-flashcards/`（「闪卡复盘 v2.0」卡牌桌台间隔重复工具，完整演示了全部 8 项 SDK v1.1 权限、真 3D 翻面、问答/四选一双卡型与双通道制卡工坊）。

### 2.2 最小 `manifest.json`

```json
{
  "id": "my-study-timer",
  "name": "艾宾浩斯节奏表",
  "version": "1.0.0",
  "description": "按学习目标查看每日复盘节奏，自动同步宿主主题皮肤。",
  "author": "社区贡献者",
  "entry": "index.html",
  "icon": "timer",
  "permissions": ["theme", "storage", "read:goals", "write:toast"],
  "min_app_version": "1.6.0"
}
```

创建完成后，打开应用 **偏好设置 → 扩展 MOD → 重新扫描本地目录**，打开开关并点击「立即打开」即可实时预览。

---

## 三、`manifest.json` 字段与权限规范

### 3.1 清单字段校验规则

| 字段 | 必填 | 类型 | 校验规则与默认值 |
| :--- | :---: | :--- | :--- |
| `id` | 是 | `string` | 必须匹配 `^[a-z0-9][a-z0-9_-]{1,47}$`（2~48 位，小写字母/数字开头），且与所在文件夹名完全一致；不可使用保留字 |
| `name` | 是 | `string` | 展示名称，1~40 字 |
| `version` | 是 | `string` | 版本号字符串，1~24 字（推荐使用 SemVer 如 `2.0.0`） |
| `description` | 否 | `string` | 简短介绍，默认 `""`，最长 200 字 |
| `author` | 否 | `string` | 作者或组织名，默认 `"社区贡献者"`，最长 60 字 |
| `entry` | 否 | `string` | 相对入口文件路径，默认 `"index.html"`；仅允许 `.html` / `.htm`，禁止 `/`、`\`、`..`，且文件必须真实存在 |
| `icon` | 否 | `string` | 白名单图标名，默认 `"puzzle"`；非法值自动回落 `"puzzle"` |
| `permissions` | 否 | `string[]` | 默认 `["theme"]`；若包含未在 SDK v1.1 白名单中的权限标识，清单校验将直接失败并提示具体未知权限名 |
| `min_app_version` | 否 | `string` | 建议最低宿主版本，默认 `""`，最长 24 字 |

**保留字 `id`（禁止占用）**：
`home`、`goals`、`copilot`、`cabin`、`settings`、`install-sample`、`import-zip`、`assets`、`storage`、`system`、`core`。

**白名单图标 `icon`（10 个）**：
`puzzle`、`layers`、`book-open`、`brain`、`sparkles`、`timer`、`cards`、`compass`、`wrench`、`flask`。

### 3.2 SDK v1.1 八项权限说明

| 权限标识 | 设置页中文徽章 | 对应能力与数据边界 |
| :--- | :--- | :--- |
| `theme` | 主题适配 | 接收宿主广播的 CSS 设计令牌、主题名与排版密度 |
| `storage` | 独立存储 | 读写仅属于本 MOD 的 JSON 对象存储（UTF-8 上限 **`2 MB`**，即 `2097152` 字节） |
| `read:goals` | 只读目标 | 只读获取用户的学习目标列表与完成进度摘要 |
| `read:reflections` | 只读认知卡 | 只读获取用户的收工小结与费曼认知卡（最近 200 条） |
| `read:notes` | 只读学习笔记 | 只读获取学习舱资料摘要与锚点笔记（**已脱敏，自动剔除所有本机磁盘路径**） |
| `write:toast` | 顶部轻提示 | 在宿主顶部触发轻提示气泡（文案自动截断至 ≤ 120 字） |
| `clipboard:write` | 剪贴板写入 | 通过宿主安全写入系统剪贴板（规避不透明沙箱限制，上限 `32000` 字） |
| `ai:flashcards` | AI 智能拆卡 | 请求宿主将长文本拆解为原子短闪卡（**每次均由宿主弹窗明示字数/张数并经用户点击确认后才消耗 API Token**） |

---

## 四、`postMessage` SDK v1.1 通信协议

由于沙箱 `iframe` 处于不透明源 `null`，MOD 与宿主之间所有数据交换均通过 `window.parent.postMessage(message, '*')` 完成，协议通道名固定为 `"ai-study-mod"`。

### 4.1 消息信封格式

**MOD → 宿主（请求）**：
```json
{
  "channel": "ai-study-mod",
  "version": "1.1",
  "requestId": "req-1732640000-1",
  "action": "storage.get",
  "payload": {}
}
```

**宿主 → MOD（响应）**：
```json
{
  "channel": "ai-study-mod",
  "requestId": "req-1732640000-1",
  "ok": true,
  "data": {}
}
```
若未声明权限、参数非法或用户在确认浮层点击取消，宿主返回 `ok: false` 与中文 `error` 字段。

**宿主 → MOD（主题变更主动广播）**：
在 iframe 加载完成、响应 `ready`/`getTheme`、以及用户切换皮肤 / 密度 / 自定义强调色时自动推送：
```json
{
  "channel": "ai-study-mod",
  "type": "theme-change",
  "theme": "warm-paper",
  "density": "comfortable",
  "colorScheme": "light",
  "vars": {
    "--bg-canvas": "...",
    "--bg-app": "...",
    "--bg-surface": "...",
    "--text-primary": "...",
    "--accent": "..."
  }
}
```

### 4.2 全部 10 个 Action 接口表

| `action` | 所需权限 | `payload` 入参 | 返回 `data` 结构与安全约束 |
| :--- | :--- | :--- | :--- |
| `ready` | 无需 | `{}` | `{ theme, density, colorScheme, vars, plugin: { id, name, version } }` |
| `getTheme` | 无需或 `theme` | `{}` | 同 `ready` |
| `storage.get` | `storage` | `{}` | 当前 MOD 已保存的 JSON 对象（初次为空 `{}`） |
| `storage.set` | `storage` | `{ data: Record<string, unknown> }` | `{ size_bytes: number }`（`data` 必须为纯 JSON 对象且 UTF-8 ≤ `2097152` 字节，即 **2 MB**） |
| `goals.list` | `read:goals` | `{}` | `GoalOut[]`（包含 `id, title, description, color, target_date, current_stage, status, total_tasks, completed_tasks, total_focus_mins, days_left`） |
| `reflections.list` | `read:reflections` | `{}` | `ReflectionOut[]`（包含 `id, goal_id, goal_title, task_title, date, user_note, ai_questions, knowledge_card, mastery_level`） |
| `notes.list` | `read:notes` | `{}` | `{ resources, notes }`：最多 30 条含笔记资料的脱敏摘要与全部锚点笔记（**绝不含任何本机文件路径**） |
| `toast.show` | `write:toast` | `{ message: string, variant?: 'info' \| 'success' \| 'warning' \| 'error' }` | `{ shown: true }`（`message` 超 120 字自动截断） |
| `clipboard.write` | `clipboard:write` | `{ text: string }` | `{ copied: true }`（非空字符串且长度 ≤ `32000` 字；宿主自动兼容 Clipboard API 与 WebView2 回落复制） |
| `ai.generateFlashcards` | `ai:flashcards` | `{ source_text: string, deck_name?: string, card_style?: 'mixed' \| 'qa' \| 'choice', max_cards?: number, goal_id?: number \| null, thinking_effort?: string \| null }` | `{ cards: GeneratedFlashcardItem[], total_tokens: number, latency_ms: number }`；`source_text` 须为 `10~10000` 字、`max_cards` 为 `3~30`（默认 `12`） |

### 4.3 `ai.generateFlashcards` 安全确认机制

为杜绝任何第三方 MOD 静默消耗用户的 API 额度，宿主对 `ai.generateFlashcards` 实施严格的三重保护：
1. **单并发锁**：同一时刻只允许 1 个待确认或执行中的拆卡请求，并发重入直接返回中文提示；
2. **宿主明示授权浮层**：收到请求并完成基础参数校验后，宿主在舞台上方弹出独立确认浮层，清晰展示「发起扩展名称、源文本字数、目标卡组、预计张数与题型偏好」，明确告知将发起 1 次本机大模型 API 请求；
3. **取消零消耗**：用户点击「取消」、按 `Esc`、重新加载或切换离开当前 MOD 时，宿主立即回传 `{ ok: false, error: "已取消 API 拆卡" }`（已发起时同步 `AbortController` 中止），绝不静默扣费。

> 建议 MOD 侧调用 `ai.generateFlashcards` 时把 `timeoutMs` 设为 `300000`（5 分钟），以免用户阅读确认浮层或大模型推理耗时较长时被客户端提前超时中断。

### 4.4 可直接复制的轻量封装代码（SDK v1.1，零依赖）

将下面这段封装粘贴到你的 `app.js` 顶部即可快速接入全部 SDK v1.1 能力与实时换肤：

```javascript
class StudyModBridge {
  constructor() {
    this.channel = 'ai-study-mod';
    this.version = '1.1';
    this.seq = 0;
    this.pending = new Map();
    this.themeListeners = new Set();

    window.addEventListener('message', (event) => {
      if (event.source !== window.parent) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.channel !== this.channel) return;

      if (msg.type === 'theme-change') {
        this.applyTheme(msg);
        this.themeListeners.forEach((fn) => fn(msg));
        return;
      }

      if (typeof msg.requestId === 'string' && this.pending.has(msg.requestId)) {
        const task = this.pending.get(msg.requestId);
        this.pending.delete(msg.requestId);
        window.clearTimeout(task.timer);
        if (msg.ok) task.resolve(msg.data);
        else task.reject(new Error(msg.error || '宿主请求失败'));
      }
    });
  }

  applyTheme(snapshot) {
    const root = document.documentElement;
    if (snapshot.theme) root.setAttribute('data-theme', snapshot.theme);
    if (snapshot.density) root.setAttribute('data-density', snapshot.density);
    if (snapshot.colorScheme === 'dark' || snapshot.colorScheme === 'light') {
      root.style.colorScheme = snapshot.colorScheme;
    }
    if (snapshot.vars && typeof snapshot.vars === 'object') {
      Object.entries(snapshot.vars).forEach(([k, v]) => {
        if (k.startsWith('--') && typeof v === 'string') {
          root.style.setProperty(k, v);
        }
      });
    }
  }

  onThemeChange(fn) {
    this.themeListeners.add(fn);
    return () => this.themeListeners.delete(fn);
  }

  request(action, payload = {}, timeoutMs = 18000) {
    return new Promise((resolve, reject) => {
      this.seq += 1;
      const requestId = `mod-${Date.now()}-${this.seq}`;
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('宿主响应超时'));
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      window.parent.postMessage(
        {
          channel: this.channel,
          version: this.version,
          requestId,
          action,
          payload,
        },
        '*'
      );
    });
  }

  async init() {
    const info = await this.request('ready');
    this.applyTheme(info);
    return info;
  }

  getStorage() {
    return this.request('storage.get');
  }

  setStorage(data) {
    return this.request('storage.set', { data });
  }

  listGoals() {
    return this.request('goals.list');
  }

  listReflections() {
    return this.request('reflections.list');
  }

  listNotes() {
    return this.request('notes.list');
  }

  toast(message, variant = 'info') {
    return this.request('toast.show', { message, variant });
  }

  writeClipboard(text) {
    return this.request('clipboard.write', { text });
  }

  generateFlashcards(payload) {
    return this.request('ai.generateFlashcards', payload, 300000);
  }
}

// 使用示例
const bridge = new StudyModBridge();
bridge.init().then(async (info) => {
  const saved = await bridge.getStorage();
  const goals = await bridge.listGoals();
  await bridge.toast(`已连接宿主主题：${info.theme}，读取到 ${goals.length} 个目标`, 'success');
});
```

---

## 五、官方示例 `official-flashcards v2.0` 卡包 JSON 交换格式

无论是使用 **0 Token 外部免费 Agent（WorkBuddy / Trae / 网页免费 AI）** 制卡粘贴导入，还是通过卡组架导出分享卡包，均遵循以下轻量、自描述的标准 JSON 结构（同时也兼容直接传入卡片数组 `[...]` 或 `Q: / A:` 文本行）：

```json
{
  "format": "ai-study-flashcards-deck",
  "version": "2.0",
  "deckName": "考公 / 资料分析",
  "cards": [
    {
      "type": "qa",
      "front": "已知现期量 A 和增长率 r，基期量核心公式？",
      "back": "基期量 = A / (1 + r)；当 |r| <= 5% 时可用化除为乘近似：A * (1 - r)。",
      "options": [],
      "answer_index": null,
      "hint": "现期除以 1+r",
      "tag": "基期量"
    },
    {
      "type": "choice",
      "front": "现期比重为 A/B，部分增速为 a，整体增速为 b，当 a > b 时，现期比重较基期：",
      "back": "两期比重差公式为 (A/B) * (a - b) / (1 + a)。当 a > b 时比重上升，且上升幅度小于 |a - b|。",
      "options": [
        "上升，且幅度小于 |a - b|",
        "上升，且幅度大于 |a - b|",
        "下降，且幅度小于 |a - b|",
        "保持不变"
      ],
      "answer_index": 0,
      "hint": "a 大于 b 即上升",
      "tag": "两期比重"
    }
  ]
}
```

> 容错说明：若外部工具产出的 `choice` 卡片缺失有效 `2~4` 个选项或 `answer_index` 越界，后端拆卡端点与 `official-flashcards v2.0` 导入解析器都会自动将其安全降级为 `qa` 问答卡，绝不报错丢失卡片。

---

## 六、宿主 CSS 设计令牌表

宿主会自动将当前激活皮肤（**晨光手账 `warm-paper`** / **极简白昼 `minimal-crisp`** / **静谧深空 `quiet-dark`**）以及用户自定义强调色覆写后的最终计算值，通过 `vars` 实时推送给 MOD。

### 6.1 完整下发令牌清单

| 分组 | CSS 变量名 | 用途说明 |
| :--- | :--- | :--- |
| 背景表面 | `--bg-canvas`、`--bg-app`（同义别名）、`--bg-sidebar`、`--bg-surface`、`--bg-surface-elevated`、`--bg-surface-subtle`、`--bg-hover`、`--bg-active`、`--bg-overlay` | 页面画布、主卡片、抬升弹窗、浅底分区、悬停/激活态与遮罩层 |
| 文字层级 | `--text-primary`、`--text-secondary`、`--text-muted`、`--text-on-accent` | 标题正文、说明文字、弱化提示、强调色按钮前景字 |
| 强调与暖色 | `--accent`、`--accent-hover`、`--accent-soft`、`--accent-border`、`--accent-ring`、`--warm-wood`、`--warm-wood-soft` | 主操作按钮、焦点光环、激活胶囊与手账暖木点缀 |
| 边框与投影 | `--border-subtle`、`--border-default`、`--border-strong`、`--surface-highlight`、`--shadow-xs`、`--shadow-sm`、`--shadow-md`、`--shadow-lg` | 细分割线、输入框描边与多层级柔和阴影 |
| 圆角、动效与字体 | `--radius-xs`、`--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-xl`、`--radius-pill`、`--ease-out`、`--font-sans`、`--font-mono` | 控件圆角、缓动曲线与中文字体/等宽数字字体栈 |
| 四态语义色 | `--status-on` / `-soft` / `-border`、`--status-off` / `-soft` / `-border`、`--status-bad` / `-soft` / `-border`、`--status-idle` / `-soft` / `-border` | 成功/掌握、提醒/模糊、警示/错误、信息胶囊 |
| 滚动条 | `--scrollbar-thumb`、`--scrollbar-thumb-hover` | 自定义细滚动条配色 |

### 6.2 三套皮肤无缝融合建议

- **禁止硬编码色值**：在 CSS 中始终通过 `var(--bg-surface, Field)`、`var(--text-primary, CanvasText)`、`var(--accent, Highlight)` 写法消费令牌；如需半透明遮罩或渐变纹样，可使用标准 `color-mix(in srgb, var(--accent, Highlight) 12%, transparent)`，彻底告别暗色模式下刺眼白块。
- **适配双排版密度与动态减弱**：在 `style.css` 中可添加 `[data-density='compact']` 规则适配紧凑模式，并对 3D 翻面等动效提供 `@media (prefers-reduced-motion: reduce)` 降级规则。
- **内置矢量图标**：不要依赖外部图标字体或 CDN，直接使用内联 `<svg stroke="currentColor" fill="none">` 即可自动随主题变色。

---

## 七、本地热调试技巧（`app/data/plugins/`）

1. **零缓存热刷新**：静态资产接口已附加 `Cache-Control: no-store`。你直接在 `app/data/plugins/<your-mod>/` 下修改 `index.html`、`style.css` 或 `app.js` 后，点击 MOD 顶部宿主信息条右侧的 **「重新加载」** 按钮即可秒级看到改动，无需重启后端或重新打包。
2. **清单改动刷新**：修改了 `manifest.json`（如增减 `permissions`、升级 `version`、更换 `icon`）后，进入 **偏好设置 → 扩展 MOD → 重新扫描本地目录** 使新清单生效；官方示例升级版本后，设置页会自动提示「升级至 vX.Y.Z（保留进度）」。
3. **损坏目录排查**：如果 `manifest.json` JSON 格式损坏、目录名与 `id` 不一致、声明了不支持的权限或入口文件缺失，列表不会崩溃，而会在设置页对应卡片中**原样展示具体中文排查原因**，修复后点「重新扫描」即可恢复可启用态。
4. **存储容量预估**：写入 `storage.set` 前建议通过 `new TextEncoder().encode(JSON.stringify(data)).length` 自行预估 UTF-8 字节数，控制在 **`2 MB`**（`2097152` 字节）以内，并在临近 `1.8 MB` 时温和提示用户。

---

## 八、`.zip` 打包发布规范与自检清单

### 8.1 打包格式与安全上限

社区分享 MOD 时打包为标准 `.zip` 文件，后端自动兼容**两种目录结构**：
- **平铺根目录**：`manifest.json`、`index.html` 等直接位于压缩包根层；
- **单层包裹目录**：压缩包根层仅含一个 `<mod_id>/` 文件夹，其内包含 `manifest.json` 与资产文件。

（打包器产生的 `__MACOSX`、`.DS_Store`、`Thumbs.db`、`desktop.ini` 会自动过滤忽略。）

**硬性安全约束**：
- `.zip` 压缩包体积 **≤ 5 MB**；
- 压缩包内文件总数 **≤ 100 个**，解压后总体积 **≤ 15 MB**；
- 严禁符号链接、路径穿越（`..`）与任意可执行后缀；
- 允许的静态文件扩展名白名单：
  `.json`、`.html`、`.htm`、`.js`、`.mjs`、`.css`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.woff`、`.woff2`、`.ttf`、`.txt`、`.md`。

### 8.2 发布前自检清单

- [ ] `manifest.json` 为 UTF-8 编码，`id` 符合正则且未占用保留字，`permissions` 仅申请实际用到的最小权限集合（SDK v1.1 共 8 项可选）。
- [ ] HTML / CSS / JS 中全部脚本、样式、图片均使用**相对路径**（如 `./app.js`、`./style.css`），**零外部 CDN**、**零 `fetch` 外网请求**。
- [ ] 未使用 `localStorage` / `sessionStorage` / `document.cookie` / `<form action>`，全部数据、剪贴板与拆卡请求均走 `postMessage` Bridge。
- [ ] 已在 **晨光手账 / 极简白昼 / 静谧深空** 三套主题与 **舒展 / 紧凑** 双密度下验证过界面对比度与布局。
- [ ] 通过 **偏好设置 → 扩展 MOD → 导入 .zip 扩展包** 实际测试首次导入、同 ID 覆盖更新（验证原有存储进度未丢）与卸载流程。
