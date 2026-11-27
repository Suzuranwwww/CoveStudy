# Phase 3 · 第二棒终极泛用增强：外部软件无感并排融合 + 一键抓左窗问 AI + WASAPI 系统声音实时听课复盘强契约 (`docs/contracts/PHASE3_EXTERNAL_LIVE_API.md`)

> **核心理念（反臃肿 · 零侵入 · 零额外 Token 负担）**：
> * 严禁跨进程 `SetParent` 硬嵌入（避免中文输入法卡死、Electron/模拟器黑屏与机构网课风控）；
> * 保持大窗全部操作按键位置 **0 变动**，仅在 380px 贴边伴学条内以一根低调单行 **「伴学联动条」（~34px 高）** 渐进式挂载三大泛用能力；
> * **后台实时听课全程 0 Token（¥0.00）**：复用本机已装的 230MB `SenseVoice-Small + Silero VAD` 离线引擎，下课总结时自动按 14,000 字均匀采样上限合并为 **1 次 API 请求**，1 小时直播/网课总成本仍仅约 ¥0.03～0.08！
> * **L3 数据库变更**：**0 改表**（零侵入现有表结构；实时听课逐字稿驻留轻量内存缓冲，绝不落盘 GB 级音频文件，复盘总结可一键转存 `resource_notes` 或 `study_reflections` 认知卡）。
>
> **适用工单**：
> * **`T3.2c`**（`dsv4.1flash1017`）：桌面壳 3 个新 Win32 桥接方法（14 → 17 个：`list_external_windows` / `snap_external_window` / `capture_external_window` 含纯黑防截屏检测）+ 后端 `live_asr_service.py`（WASAPI Loopback 环回实时听写 + 97.8KB `PyAudioWPatch` 按需一键安装）+ `POST /api/ai/live-summarize`（基于实时听写逐字稿与可选 0～2 张抓图的四段学霸复盘讲义）+ 网页净化预设增补 `pan.quark.cn`（夸克网盘）与 `sihaigongkao.com`（四海公考）+ 全量离线 Mock 单测。
> * **`T3.2d`**（`Gemini 4 Neon`）：`desktopBridge.ts` 扩展 3 方法 + 380px 贴边伴学条低调单行「伴学联动条」（连接左侧外部软件一键无感并排 + 一键实时听课/停止收工总结）+ 伴学 AI 输入栏「抓左窗画面」快捷按钮（遇纯黑防截屏友好提示）+ 简洁实时复盘讲义视图（一键存笔记/认知卡）+ 网页预设官网映射补充夸克网盘与四海公考官网。

---

## 一、桌面壳外部软件无感融合与抓窗截屏桥接（`app/desktop_launcher.py` · 14 → 17 公开方法）

### 1.1 纯函数与常量（全部可 100% 纯内存单测）
* 常量：
  * `CAPTURE_MAX_LONG_EDGE = 1280`
  * `CAPTURE_MAX_DATA_URL_CHARS = 1_550_000`（约 ≤ 1.15MB，安全低于后端 1.5MB 硬上限）
  * `BLACK_FRAME_MEAN_THRESHOLD = 2.5`
  * `BLACK_FRAME_STD_THRESHOLD = 2.0`
  * `_IGNORED_PROCESS_NAMES = frozenset({"explorer.exe", "shellexperiencehost.exe", "searchhost.exe", "startmenuexperiencehost.exe", "applicationframehost.exe", "textinputhost.exe", "lockapp.exe"})`
  * `_IGNORED_WINDOW_TITLES = frozenset({"program manager", "windows input experience", "default ime", "msctfime ui"})`
* 纯函数 `filter_external_window_entries(raw_entries: list[dict[str, Any]], *, own_pid: int) -> list[dict[str, Any]]`：
  * 过滤掉本进程 `pid == own_pid`、空标题、最小化/不可见或极小工具浮窗（宽 < 200 或高 < 140）、系统壳进程与系统保留标题，去重并按显示顺序返回 `[{"hwnd": int, "title": str, "process_name": str, "pid": int}]`（最多 30 条）。
* 纯函数 `compute_external_snap_rect(work_area: WindowRect, *, dock_side: str = "right", dock_width: int = 380) -> WindowRect`：
  * 计算外部目标软件在 `work_area`（`rcWork`，绝不遮挡任务栏）中与贴边伴学条无缝并排的矩形：
    * `safe_dock = min(max(int(dock_width), DOCK_MIN_WIDTH), min(DOCK_MAX_WIDTH, max(DOCK_MIN_WIDTH, work_area.width // 2)))`
    * `ext_w = max(480, work_area.width - safe_dock)`
    * 当 `dock_side == "left"` → `x = work_area.x + safe_dock`；否则（默认 `"right"`）→ `x = work_area.x`；
    * `y = work_area.y`，`height = work_area.height`。
* 纯函数 `encode_captured_pil_image(img: Any) -> dict[str, Any]`：
  * 使用已安装的 `Pillow`（`PIL.Image` + `PIL.ImageStat`，**0 新增依赖**）：
    1. 转 `RGB` 后取 `64×36` 灰度缩略图计算均值 `mean` 与标准差 `stddev`：
       - 若 `mean < BLACK_FRAME_MEAN_THRESHOLD and stddev < BLACK_FRAME_STD_THRESHOLD`，返回：
         `{"ok": False, "black_screen_blocked": True, "data_url": "", "width": 0, "height": 0, "size_kb": 0, "error": "该外部软件可能开启了系统级防截屏保护（抓到的画面为纯黑），已阻止发送以免白白消耗 Token。建议开启「实时听课」或直接口述提问。"}`
    2. 否则等比缩放至长边 ≤ `CAPTURE_MAX_LONG_EDGE`（1280px），迭代 JPEG 质量（84 → 76 → 68 → 58 → 48）编码至 Data URL ≤ `CAPTURE_MAX_DATA_URL_CHARS`，返回：
       `{"ok": True, "black_screen_blocked": False, "data_url": "data:image/jpeg;base64,...", "width": int, "height": int, "size_kb": int, "error": ""}`。

### 1.2 Win32 适配器新增能力（`_Win32WindowBackend`）
* `enumerate_top_level_windows() -> list[dict[str, Any]]`：调用 `EnumWindows`、`IsWindowVisible`、`GetWindowTextW`、`GetWindowRect`、`GetWindowThreadProcessId` 与 `QueryFullProcessImageNameW`（无权限读进程名时静默回退空串），返回原始可见顶层窗口清单；
* `snap_target_hwnd(target_hwnd: int, rect: WindowRect) -> tuple[bool, str]`：
  * 校验 `IsWindow(target_hwnd)`（窗口已关闭返回 `(False, "目标窗口已关闭，请刷新窗口列表后重新选择。")`）；
  * 若目标窗口最小化或最大化，先 `ShowWindow(target_hwnd, SW_RESTORE)`；
  * 调用 `SetWindowPos(target_hwnd, 0, rect.x, rect.y, rect.width, rect.height, SWP_NOZORDER | SWP_SHOWWINDOW)`（若 Win32 返回 0 且 `GetLastError() == 5` 权限拒绝，返回友好中文 UIPI 提示：`"该软件以管理员权限运行，Windows 安全机制不允许自动调整其位置，请手动将其拖至屏幕左侧配合伴学条使用。"`）；
  * 成功尽力置前但不劫持我们伴学条的置顶层级。
* `grab_rect_image(rect: WindowRect) -> Any`：使用 `PIL.ImageGrab.grab(bbox=(rect.x, rect.y, rect.right, rect.bottom), all_screens=True)`（支持多屏负坐标！）。

### 1.3 `WindowControlApi` 新增 3 个公开桥接方法（总计精确 17 个公开方法）
15. **`list_external_windows() -> list[dict[str, Any]]`**：
    - 枚举并经 `filter_external_window_entries(..., own_pid=os.getpid())` 过滤，返回当前可绑定的外部软件窗口列表。
16. **`snap_external_window(target_hwnd: int, dock_side: str = "right", dock_width: int = 380) -> dict[str, Any]`**：
    - 校验 `target_hwnd` 为正整数且当前仍存活；
    - 若主窗尚未贴边（或方向与 `dock_side` 不一致），先调用 `enter_dock_mode(width=dock_width, side=dock_side, always_on_top=True)`；
    - 用 `compute_external_snap_rect(work_area, dock_side=self._dock_side, dock_width=self._dock_width)` 计算精准并排区域并调用 `snap_target_hwnd(target_hwnd, ext_rect)`；
    - 返回 `{"ok": bool, "target_hwnd": int, "dock_state": self.get_state(), "error": str}`。
17. **`capture_external_window(target_hwnd: int) -> dict[str, Any]`**：
    - 校验 `target_hwnd` 存活且非最小化（若最小化返回友好中文提示“目标软件当前处于最小化状态，请先恢复显示后再抓图”）；
    - 读取目标窗口真实屏幕矩形 `get_window_rect(target_hwnd)`，按当前屏幕工作区合理裁边后调用 `grab_rect_image(rect)` → `encode_captured_pil_image(img)` 返回结果（内置纯黑防截屏拦截，绝不崩溃）。

---

## 二、后端 WASAPI 系统声音实时听课引擎（`/api/asr/live/*`）

### 2.1 新建 `app/backend/services/live_asr_service.py`（复用 230MB SenseVoice + Silero VAD！）
* **音频依赖轻量探测**：`importlib.util.find_spec("pyaudiowpatch") is not None`（仅 **97.8 KB** 官方 Windows Python 3.12 轮子！）；
* **纯函数（100% 离线单测）**：
  * `resample_audio_to_16k_mono(pcm_bytes: bytes, *, src_rate: int, channels: int, sample_width: int = 2) -> np.ndarray`：用 `numpy` 把 WASAPI Loopback 的任意采样率（如 48000Hz / 44100Hz）与声道数（双声道/多声道）向量化转为 16000Hz 单声道 `float32` `[-1.0, 1.0]` 一维数组；
  * `build_live_transcript_text(segments: list[dict[str, Any]], *, max_chars: int = 14000, max_segments: int = 800) -> dict[str, Any]`：复用与 `resource_service` 同款的等间隔均匀采样逻辑，返回带 `[MM:SS]` 时间戳的完整逐字稿（超长直播课首/中/尾全覆盖，绝不爆 Token！）。
* **后台守护采集与实时识别状态机**：
  * 同一时间单实例运行（最大连续时长安全护栏 `LIVE_MAX_SECONDS = 4 * 3600` = 4 小时，到点自动平滑停止防忘记关闭）；
  * 启动时通过 `pyaudiowpatch.PyAudio().get_default_wasapi_loopback()` 自动打开系统默认输出环回设备（支持耳机/音箱/蓝牙，**绝不录用户麦克风隐私**！），按 ~100ms 块读取 PCM → `resample_audio_to_16k_mono` → 512 滑窗喂 `Silero VAD` → 每弹出一个语音段立刻送已加载的 `OfflineRecognizer.from_sense_voice(..., use_itn=True)` 解码并经 `asr_service.clean_segment_text` 清洗追加到内存列表；
  * 停止时自动 `vad.flush()` 排空尾段并安全释放 PyAudio 音频流与识别器内存。

### 2.2 新增路由（扩展 `app/backend/routers/asr.py`）
* **`GET /api/asr/live/status`** → `LiveAsrStatusOut`：
  ```json
  {
    "audio_pkg_installed": false,
    "asr_engine_ready": false,
    "ready": false,
    "installing_audio": false,
    "recording": false,
    "language": "auto",
    "device_name": "",
    "elapsed_sec": 0.0,
    "segment_count": 0,
    "transcript_chars": 0,
    "recent_segments": [],
    "error": ""
  }
  ```
  * `recent_segments` 最多返回最近 6 条 `{"start": float, "end": float, "label": "MM:SS", "text": str}`，供伴学条展示一句滚动实时字幕确认“正在听清老师讲课”！
* **`POST /api/asr/live/install-audio`** → 后台/快速调用 `[sys.executable, "-m", "pip", "install", "PyAudioWPatch"]`（仅 97.8KB，几秒装完！幂等防重入），返回 `LiveAsrStatusOut`。
* **`POST /api/asr/live/start`**（可选体 `LiveAsrStartIn`: `{"language": "auto", "clear_previous": false}`）：
  * 校验 `asr_service.engine_ready()`（未装 230MB SenseVoice 返回中文 400）与 `audio_pkg_installed`（未装 `PyAudioWPatch` 返回中文 400 引导一键安装 98KB 音频模块）；
  * 若已在运行中，幂等返回当前 `LiveAsrStatusOut`；
  * `clear_previous=True` 时先清空上一节残留缓冲，否则自动接着续录（方便课间暂停再继续！）。
* **`POST /api/asr/live/stop`** → 停止环回采集、flush 尾段，返回最新 `LiveAsrStatusOut`。
* **`POST /api/asr/live/clear`** → 若正在录制返回 HTTP 409 中文提示；否则清空内存逐字稿缓冲，返回最新 `LiveAsrStatusOut`。

---

## 三、实时听课下课一键复盘总结 & 网页预设增补

### 3.1 `POST /api/ai/live-summarize`（`routers/ai.py` + `ai_service.py` + `schemas.py`）
* 请求体 `AiLiveSummarizeIn`：
  ```json
  {
    "title": "四海公考 · 资料分析直播课",
    "goal_id": null,
    "extra_images": [],
    "extra_notes": "",
    "thinking_effort": "auto"
  }
  ```
  * `extra_images`：最多 2 张上课途中随手抓的板书/题目图（复用 `_validate_cabin_image` 校验 ≤ 1.5MB）；
  * `extra_notes`：可选补充要点（≤ 1500 字）。
* 响应体 `AiLiveSummarizeOut`：
  ```json
  {
    "summary_markdown": "...",
    "segment_count": 128,
    "elapsed_sec": 3420.0,
    "context_used": "...",
    "latency_ms": 4200,
    "total_tokens": 5820
  }
  ```
* 后端执行逻辑：
  * 从 `live_asr_service` 读取当前已听写的完整逐字稿（若正在录则自动先读取当前已累积片段，不强制打断；若 0 句返回中文 400“还没有听写到课程内容，请先开启「实时听课」记录一段时间后再总结。”）；
  * 调用 `build_live_transcript_text(..., max_chars=14000, max_segments=800)` 确保**Token 成本与本地视频 100% 持平**；
  * 完全复用 `video_transcript` 的 **四段学霸级自我复盘 System Prompt**（含 3 道自测题与视觉校准语音铁律）+ 目标关联 V1.6 专属 Skill 注入 + 五档思考强度（`auto` 下有激活 Skill 自动升档 `high`，否则 `low`；日志 feature 记 `cabin_summary_transcript`）；
  * 纯文本只读返回结果，由前端呈现并提供「存入某资料笔记 / 转存认知卡 / 复制 Markdown」一键落盘！

### 3.2 网页净化预设库增补 2 套高频平台（`resource_service.py`）
* `BUILTIN_PURIFY_PRESETS` 由 5 套扩充为 **7 套**（顺序保持既有 5 套前 4 套不变，将新 2 套插入在 `generic` 之前）：
  1. `bilibili.com` — B站 · 专注看课模式
  2. `icourse163.org` — 中国大学 MOOC · 纯净慕课模式
  3. `fenbi.com` — 粉笔 · 纯净听课刷题模式
  4. `youtube.com` — YouTube · 纯净看课模式
  5. **`pan.quark.cn`** — **夸克网盘 · 纯净看课模式**（隐藏推广横幅、客户端下载浮层、会员促销弹窗与右侧无关栏）
  6. **`sihaigongkao.com`** — **四海公考 · 纯净听课模式**（隐藏客服浮窗、营销推广横幅与无关侧栏）
  7. `generic` — 通用文档/博客 · 阅读净化模式

---

## 四、前端零拥挤克制交互规范（`T3.2d` · `Gemini 4 Neon` 严格对齐）

1. **大窗操作按键 0 变动**：首页、目标、AI 伴学、学习舱视频/PDF 主舞台、顶栏、侧边栏**不增删任何按钮、不挪动任何位置**！
2. **仅在 `AddResourceModal.tsx` 同步补全 2 条官网自动填充**：`pan.quark.cn` → `https://pan.quark.cn`，`sihaigongkao.com` → `https://www.sihaigongkao.com`。
3. **380px 贴边伴学条 (`DockCompanionView.tsx`) 极简渐进披露**：
   - 保持顶部拖动栏 + 迷你专注条 + 双页签（`速记 | 伴学 AI`）原位不动；
   - 仅在迷你专注条下方增加 **1 根 34px 低调单行「伴学联动条」**：
     - 左侧：**「连接左侧软件」**（点开轻浮层列举外部运行窗口，点选即一键「左外部软件 + 右 380px 伴学条」无感并排；已绑定后显示紧凑胶囊 `已并排：<应用名>` + 重对齐按钮 + 解除按钮）；
     - 右侧：**「实时听课」**（未装引擎或未装 98KB 音频模块时，弹出极轻内联引导一键装好；开启后显示克制呼吸红点 + `听写中 MM:SS · N 句` + 悬停/展开看最新 1 句实时字幕 + 「停止」按钮；只要缓冲中有句数，停止后单行条旁浮现一枚精致「收工复盘」胶囊按钮）；
   - **伴学 AI 输入栏**：当已绑定左侧外部软件时，在输入框工具栏左侧自动出现 1 枚克制图标按钮 **「抓左窗」**（点击调用 `captureExternalWindow(boundHwnd)`，成功自动挂为当前截图并同时记住最近最多 2 张抓图供下课复盘校准；遇 `black_screen_blocked` 弹出温和中文提示绝不发图）；
   - **「收工复盘」轻量抽屉/弹卡**（在伴学条内展开，支持选择标题、关联目标 Skill、五档思考强度、是否附带途中抓过的 ≤2 张图 → 调用 `POST /api/ai/live-summarize` → 展示四段学霸复盘讲义并支持一键「存为笔记」/「转存认知卡」/「复制」/「清空记录」）。
4. **红线铁律**：100% CSS Design Tokens（0 硬编码色值）、全量 `lucide-react` 图标（0 Emoji）、0 外网 CDN、380px 零横向滚动、不改动 `registry/modules.ts`。
