# Phase 3 · 第二棒：WebView2 净化学习窗（「学习版 Via」）& 外部课软贴边伴学条强契约 (`docs/contracts/PHASE3_WEB_DOCK_API.md`)

> **适用工单**：
> * **`T3.2a`**（`dsv4.1flash1017`）：桌面壳 `desktop_launcher.py` Win32 动态最小宽度 + 置顶贴边伴学模式（`enter_dock_mode` / `exit_dock_mode` / `set_always_on_top`）+ 单实例持久化登录 WebView2 净化学习子窗（`open_purify_window` / `apply_purify_css` / `close_purify_window` / `get_purify_window_state`）+ 后端网页净化规则预设库与域名持久化覆盖 API（`/api/resources/purify-presets`）+ `POST /api/ai/chat` 支持可选单图 `image_data_url` 与 `thinking_effort`（供贴边伴学条 `Ctrl+V` 零资料门槛截图提问！）+ 全量 Mock 隔离单测。
> * **`T3.2b`**（`Gemini 4 Neon`）：`desktopBridge.ts` 桥接扩展 + 380px 贴边伴学条专属紧凑模式（`DockCompanionView.tsx`，集成权威迷你专注计时 + 速记笔记 + `Ctrl+V` 截图伴学 AI 与五档思考强度）+ 顶栏一键「贴边伴学」入口 + 学习舱正式解锁「网页课程（`web`）」资料登记、净化预设一键切换、自定义 CSS 实时热更新与「左净化窗 + 右贴边伴学」一键双屏联动！
>
> **L3 数据库变更**：**0 改表**（完全复用 `study_resources` 已有的 `resource_type='web'` 与 `purify_css` 字段、`resource_notes` 已有的 `anchor_type='web'` 字段，以及 `app_settings["cabin.purify_rules"]` 存域名级自定义净化覆盖规则！）。
> **核心导航栏红线**：**不新增侧边栏一级入口**（核心侧栏严格保持 4 项：`首页大厅 / 目标与计划 / AI 伴学 / 学习舱`）。

---

## 一、桌面壳桥接扩展（`app/desktop_launcher.py` · `WindowControlApi`）

### 1.1 常量与 Win32 贴边工作区几何纯函数（全部可 100% 离线单测）
* 贴边常量：
  * `DOCK_DEFAULT_WIDTH = 380`
  * `DOCK_MIN_WIDTH = 340`
  * `DOCK_MAX_WIDTH = 520`
  * `DOCK_MIN_HEIGHT = 520`
  * `HWND_TOPMOST = -1` / `HWND_NOTOPMOST = -2`
* 纯函数 `compute_dock_rect(work_area: WindowRect, *, width: int = 380, side: str = "right") -> WindowRect`：
  * 在当前显示器工作区 `work_area`（`rcWork`，**绝不遮挡 Windows 任务栏！**）内计算贴边矩形：
    * `safe_w = min(max(int(width), DOCK_MIN_WIDTH), min(DOCK_MAX_WIDTH, max(DOCK_MIN_WIDTH, work_area.width // 2)))`
    * `side == "left"` → `x = work_area.x`；否则（默认 `"right"`）→ `x = work_area.right - safe_w`；
    * `y = work_area.y`，`height = work_area.height`。
* 纯函数 `compute_purify_window_rect(work_area: WindowRect, *, docked: bool = False, dock_side: str = "right", dock_width: int = 380) -> WindowRect`：
  * 计算 WebView2 净化学习窗打开时的理想位置与尺寸：
    * 若主窗当前已贴边（`docked=True`）：净化窗精准占据工作区剩余另一侧（`width = max(640, work_area.width - dock_width)`，`x = work_area.x` 当主窗靠右 / `x = work_area.x + dock_width` 当主窗靠左，`y = work_area.y`，`height = work_area.height`），实现**左右零缝隙双屏并排**！
    * 若主窗未贴边：居中偏左放置（宽度约 `min(1180, int(work_area.width * 0.72))`，高度约 `min(820, int(work_area.height * 0.88))`）。
* 纯函数 `build_purify_inject_js(css: str) -> str`：
  * **严禁拼裸字符串或操作 `innerHTML`！** 使用 `json.dumps(css or "", ensure_ascii=False)` 安全转义后生成幂等注入脚本：
    * 在 `document.head || document.documentElement` 中查找或创建唯一 `<style id="__ai_study_purify_css__">`；
    * 当 `css` 非空时写入 `el.textContent = css`；当 `css` 为空时移除该 `<style>`（实现一键开关净化热还原，**零 DOM 死循环、绝不阻塞 B站/粉笔 React/Vue SPA**！）。
* 纯函数 `validate_purify_url(raw_url: str) -> str`：
  * **安全红线**：仅允许 `http://` 或 `https://` 且含合法主机名的网页地址（绝不允许 `file://`、`javascript:`、`data:`、`vbscript:` 等伪协议！），非法时抛 `ValueError` 返回通俗中文错误。

### 1.2 Win32 动态最小尺寸与置顶能力（`_Win32WindowBackend`）
* `install_frameless_chrome(hwnd, window, min_width, min_height, min_size_provider=None)`：
  * 在 `WM_GETMINMAXINFO` 处理中，若提供 `min_size_provider`，实时读取 `(cur_min_w, cur_min_h)` —— 正常模式返回 `(1080, 720)`，贴边模式返回 `(340, 520)`，**彻底解决系统强行把 380px 贴边窗拉宽回 1080px 的 Win32 陷阱！**
* `set_topmost(hwnd: int, topmost: bool) -> bool`：
  * 调用 `SetWindowPos(hwnd, HWND_TOPMOST if topmost else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)`。

### 1.3 `WindowControlApi` 公开方法清单（总计 14 个公开方法，所有内部成员严格 `_` 前缀）

保留原有 7 个方法（`get_state` 扩展字段向后兼容）：
1. **`get_state() -> dict[str, Any]`**：
   ```json
   {
     "frameless": true,
     "maximized": false,
     "docked": false,
     "dock_side": "right",
     "always_on_top": false
   }
   ```
2. `minimize() -> bool`
3. `toggle_maximize() -> dict[str, bool]`（若当前处于贴边态，先平滑退出贴边态再切换最大化，防状态冲突）
4. `start_drag() -> bool`
5. `start_resize(edge: str) -> bool`
6. `close() -> bool`（关闭主窗前自动调用 `close_purify_window()` 清理净化子窗，绝不留孤儿进程！）
7. `pick_local_file(kind: str = "video") -> dict[str, Any]`

新增 3 个贴边伴学方法：
8. **`enter_dock_mode(width: int = 380, side: str = "right", always_on_top: bool = True) -> dict[str, Any]`**：
   - 仅在首次由正常态进入贴边态时记录 `_pre_dock_rect` 与 `_pre_dock_maximized`（避免重复切左右边覆盖原大窗坐标！）；
   - 若当前最大化，先退出最大化；
   - 计算 `compute_dock_rect(work_area, width=width, side=side)`，置 `_docked = True`、`_dock_side`、`_dock_width`、`_always_on_top`；
   - 调用 `set_window_rect(hwnd, dock_rect)` + `set_topmost(hwnd, always_on_top)` + Win11 圆角开启，并触发 `_notify_frontend_state()`；
   - 返回最新 `get_state()`。
9. **`exit_dock_mode() -> dict[str, Any]`**：
   - 若本未贴边，幂等返回 `get_state()`；
   - 取消置顶 `set_topmost(hwnd, False)`，置 `_docked = False`、`_always_on_top = False`；
   - 若 `_pre_dock_maximized` 为真则恢复工作区最大化，否则按 `clamp_restore_rect(_pre_dock_rect, work_area, ...)` 还原回大窗原位置尺寸；
   - 触发 `_notify_frontend_state()` 并返回最新 `get_state()`。
10. **`set_always_on_top(enabled: bool) -> dict[str, Any]`**：
    - 独立切换窗口置顶态并同步 `_always_on_top`，通知前端并返回最新 `get_state()`。

新增 4 个单实例 WebView2 净化学习窗方法（共享同一 `pywebview` 持久化 `storage_path`，B站/粉笔/MOOC 一次登录永久记住！）：
11. **`open_purify_window(url: str, title: str = "", purify_css: str = "", resource_id: int | None = None, align_with_dock: bool = False) -> dict[str, Any]`**：
    - 校验 `validate_purify_url(url)`（非法返回 `{"ok": False, "error": "通俗中文提示", "open": False}`）；
    - 若 `align_with_dock=True` 且当前尚未贴边，自动先调用 `enter_dock_mode(width=380, side="right", always_on_top=True)`；
    - 单实例管理：
      - 若已有存活的净化子窗：直接 `load_url(valid_url)`、更新 `_purify_css` 并立即注入 CSS（同时保留 `events.loaded` 自动重注入钩子），并尽力将子窗置前；
      - 若无存活子窗：通过可注入的 `_purify_factory`（默认 `webview.create_window`，方便单测 100% Mock 不弹真实窗！）创建一个带原生标题栏的 Edge WebView2 窗口（尺寸按 `compute_purify_window_rect(...)` 定位，标题为 `f"{title or '净化学习窗'} · 学习版 Via"`），绑定 `events.loaded` 自动注入最新 `_purify_css` 与 `events.closed` 清理句柄引用；
    - 返回 `{"ok": True, "open": True, "url": valid_url, "title": ..., "purify_enabled": bool(purify_css.strip()), "resource_id": resource_id, "error": ""}`。
12. **`apply_purify_css(css: str) -> dict[str, Any]`**：
    - 更新 `_purify_css`；若净化子窗存活，立即执行 `evaluate_js(build_purify_inject_js(css))` 实现无刷新热更新（传空串 `""` 即实时关闭净化还原原页面！）；
    - 返回 `{"ok": True, "open": bool(alive), "purify_enabled": bool(str(css or "").strip())}`。
13. **`close_purify_window() -> dict[str, Any]`**：
    - 销毁存活的净化子窗并清空引用，返回 `{"ok": True, "open": False}`。
14. **`get_purify_window_state() -> dict[str, Any]`**：
    - 返回当前净化窗状态：`{"open": bool, "url": str, "title": str, "purify_enabled": bool, "resource_id": int | None}`（若子窗存活，尽力通过 `get_current_url()` 读取用户跳集后的最新真实 URL，供前端一键记入笔记！）。

---

## 二、后端净化规则预设库与伴学 AI 截图能力扩展（0 改 L3 表）

### 2.1 网页净化规则预设与域名自定义覆盖 API（`routers/resources.py` + `resource_service.py`）
* **内置 5 套精选净化预设（纯常量，0 外网请求）**：
  1. `bilibili.com` — **B站 · 专注看课模式**（隐藏右侧推荐列表、底部评论区、首页信息流、顶部多余活动条，保留纯净播放器 + 选集列表）
  2. `icourse163.org` — **中国大学 MOOC · 纯净慕课模式**（隐藏顶部推广、悬浮二维码、推荐课程栏）
  3. `fenbi.com` — **粉笔 · 纯净听课刷题模式**（隐藏浮动营销窗、客服气泡、促销条）
  4. `youtube.com` — **YouTube · 纯净看课模式**（隐藏右侧 `#related`、底部 `#comments`、顶部多余横幅）
  5. `generic` — **通用文档/博客 · 阅读净化模式**（隐藏通用 `.ad` / 侧边推荐 / 底部登录引导遮罩）
* 域名自定义覆盖持久化存于 `app_settings["cabin.purify_rules"]`（JSON 对象 `{ "<normalized_domain>": "<css>" }`，单域名 CSS ≤ 4000 字，最多存 50 条域名）。
* **`GET /api/resources/purify-presets`** → `PurifyPresetsOut`：
  ```json
  {
    "presets": [
      {
        "domain": "bilibili.com",
        "name": "B站 · 专注看课模式",
        "description": "隐藏右侧推荐视频、底部评论区与无关推广条，仅保留播放器与分P选集",
        "css": "...",
        "is_builtin": true,
        "has_custom_override": false
      }
    ],
    "custom_rules": {}
  }
  ```
  * 注意路由顺序：在 `routers/resources.py` 中，`/purify-presets` **必须定义在 `/{resource_id}` 之前**，防止 FastAPI 将 `"purify-presets"` 误解析为整数 `resource_id`！
* **`PUT /api/resources/purify-presets/{domain}`**（请求体 `PurifyDomainRuleIn`: `{"css": "..."}`）：
  * 规范化 `domain`（小写、去 `www.`、校验只含域名合法字符 `^[a-z0-9.-]{1,120}$`）；
  * `css` 为空字符串时删除该域名的自定义覆盖（恢复内置预设），非空时保存（≤ 4000 字）；
  * 返回 `PurifyDomainRuleOut({"domain": "...", "css": "...", "is_custom": bool})`。

### 2.2 `POST /api/ai/chat` 支持贴边伴学条 `Ctrl+V` 截图直问（向后 100% 兼容）
* 扩展 `AiChatIn`：
  * 追加 `image_data_url: str | None = None`（复用 `_validate_cabin_image` 校验合法 JPEG/PNG/WebP 且 ≤ 1.5MB）；
  * 追加 `thinking_effort: ReasoningEffortLevel | None = None`。
* `ai_service.chat(payload)`：
  * 当 `image_data_url` 为空时，行为与旧版 100% 一致（纯文本消息）；
  * 当 `image_data_url` 非空时，将最新一条 user 消息组装为 OpenAI 兼容多模态消息 `[text, image_url]`，透传 `has_image=True`（纯文本模型拒绝时返回友好中文 `VISION_UNSUPPORTED_DETAIL`），并在 `context_used` 追加 `" + 附带截图"`；
  * 同步接入五档 `thinking_effort` 解析（当请求或配置显式指定非 `auto` 档位时按 3.3 节规则生效，默认 `auto` 保持原行为零破坏！）。

---

## 三、前端架构要求（`T3.2b` · `Gemini 4 Neon` 严格对齐）

1. **`desktopBridge.ts` 完整扩展**：
   - `UseDesktopWindowResult` 新增：`isDocked`、`dockSide`、`alwaysOnTop`、`canDock`、`canPurifyWindow`、`enterDockMode(options?)`、`exitDockMode()`、`setAlwaysOnTop(enabled)`、`openPurifyWindow(options)`、`applyPurifyCss(css)`、`closePurifyWindow()`、`getPurifyWindowState()`。
2. **380px 贴边伴学条（`DockCompanionView.tsx` + `TopBar.tsx` + `App.tsx`）**：
   - 顶栏右侧新增一枚简洁克制的「贴边伴学」图标按钮（桌面壳下点击触发 `enterDockMode()`，普通浏览器下支持页内窄屏模拟预览便于体验）；
   - 当 `isDocked === true` 时，`App.tsx` 自动切换渲染 **380px 零横向滚动的 `DockCompanionView`**（替代全尺寸侧边栏+主舞台），包含：
     - **顶部极简控制栏（支持原生拖动）**：置顶图钉开关 + 左/右贴边切换 + 「展开大窗」还原按钮 + 最小化/关闭；
     - **迷你专注条**：同步复用 `App.tsx` 的权威专注状态（未开始时一键 25m / 45m 开局；进行中实时跳秒 + 一键结束结算，红线 `T-06`）；
     - **紧凑双页签：「速记」 | 「伴学 AI」**：
       - **速记**：快速下拉选择当前学习资料（支持网页课/视频/PDF），一键「抓取净化窗网址」填作锚点，快速记笔记即刻持久化到数据库；
       - **伴学 AI**：支持绑定学习目标（自动享 V1.6 专属 Skill）+ 五档思考强度迷你切换 + **全局监听 `Ctrl+V` 粘贴剪贴板截图**（自动压缩 ≤ 1.2MB 并预览缩略图，支持移除），调用 `api.aiChat`（带 `image_data_url` & `thinking_effort`），兼容全网一切外部课软（粉笔/腾讯课堂/钉钉/WPS/B站净化窗）！
3. **学习舱正式解锁「网页课程（`web`）」与「学习版 Via」净化控制台（`AddResourceModal.tsx` + `WebCabinStage.tsx` + `CabinPage.tsx`）**：
   - `AddResourceModal` 解锁第三个类型页签 **「网页课程」**：输入 `https://` 网址、标题、绑定目标，自动按域名匹配内置净化预设并预填 `purify_css`；
   - 新建 **`WebCabinStage.tsx`**（当选中 `resource_type === 'web'` 资料时在学习舱主舞台渲染）：
     - 展示当前网页课卡片、域名净化状态、一键 **「打开净化学习窗」** 与一键 **「左净化窗 + 右贴边伴学」** 双屏联动主按钮；
     - 展示可切换的 5 套内置净化预设胶囊 + 实时净化总开关 + 可折叠自定义 CSS 规则编辑器（「保存并实时热更新」同步写入资料 `purify_css` 并热推至已打开的净化窗，**无需刷新视频**！）；
     - 展示当前净化窗实时链接抓取条（「记录当前集网址为笔记」），以及非桌面壳（普通浏览器）下的友好新标签页降级入口。
   - **视觉红线**：100% CSS Design Tokens（0 硬编码色值）、全量 `lucide-react` 图标（0 Emoji）、0 外网 CDN、不新增侧边栏一级入口。
