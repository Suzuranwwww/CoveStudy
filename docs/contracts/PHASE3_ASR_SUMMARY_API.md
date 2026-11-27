# Phase 3 · 学习舱双模式全篇课程总结、选装 SenseVoice 听课引擎 & 思考强度控费强契约 (`docs/contracts/PHASE3_ASR_SUMMARY_API.md`)

> **适用工单**：
> * **`T3.1d`**（`dsv4.1flash1017`）：
>   1. 选装本地离线听课引擎（`av` + `sherpa-onnx` + 阿里达摩院 **`SenseVoice-Small int8 ONNX`** + **`Silero VAD`**，**总模型体积仅 ~230 MB**，**免装外部 `ffmpeg.exe` / ImageMagick / Node.js**，纯 CPU 转 1 小时中文网课仅约 40～90 秒，原生简体中文 + 英文 + 粤语 + 日韩 + 自动标点数字规范化 `use_itn=True`）；
>   2. 单视频流式低内存离线转 `.srt` 字幕（Silero VAD 毫秒级精准切句 + 防幻觉/重复清洗 + 自动挂载播放器字幕）；
>   3. **DeepSeek 官方 5 档思考强度（`thinking_effort`: `auto / none / low / high / max`）**：全局模型配置默认档 + 学习舱单次提问/总结覆盖档 + 结合 V1.6 Skill 激活状态自动升档深度思考；
>   4. 学霸级自我复盘总结模式 `video_transcript`（完整带时间轴逐字稿 + 0～2 张 `2×2` 高清板书终态图「视觉校准语音」互校 + 可选配套 PDF 讲义 + V1.6 Skill 注入）。
> * **`T3.1e`**（`Gemini 4 Neon`）：
>   1. 设置页「大模型配置」新增 **思考强度（默认档）** 选择器（针对 DeepSeek 及思考型模型）；
>   2. 学习舱升级 **`2×2` 高清板书终态选帧引擎**（单格 `525×294`，面积放大 4 倍、自动跳过空白白板）；
>   3. 全篇总结弹窗升级 **「轻量快速总结 / 精准听课总结（选装 ~230MB 离线引擎）」双模式切换** + **单次思考强度选择（智能 / 极速关闭 / 轻度 / 深度 / 极致）** + 一键安装字节级进度条 + 离线转写实时进度条 + 模型空间一键卸载。
>
> **L3 数据库变更**：**0 改表**（完全复用 `study_resources.subtitle_path` 与 `app_settings`；离线模型存 `get_data_dir() / "models" / "asr" / "sensevoice-small"`，转写 `.srt` 存 `get_data_dir() / "transcripts" / "res_<id>.srt"`，测试时均随 `AI_STUDY_DATA_DIR` / `AI_STUDY_DB_PATH` 自动隔离，严禁污染真实数据目录！）。

---

## 一、选装本地离线听课引擎接口（`/api/asr/*`）

### 1.1 运行时目录与下载源规范（红线 `T-05` & `N-01`）
* 动态复用 `db_manager.get_data_dir()`（实时响应 `AI_STUDY_DATA_DIR` / `AI_STUDY_DB_PATH`）：
  * 模型目录：`get_data_dir() / "models" / "asr" / "sensevoice-small"`
  * 字幕缓存目录：`get_data_dir() / "transcripts"`（单条视频原子落盘 `res_<resource_id>.srt`）
* **仅精准下载 3 个核心文件（总计 `230.17 MB`，绝不拉取整仓多余演示视频或 894MB fp32 权重！）**：
  1. `model.int8.onnx`（`228.15 MB`）：
     - 主镜像：`https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx`
     - 备源：`https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx`
  2. `tokens.txt`（`0.30 MB`）：
     - 主镜像：`https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt`
     - 备源：`https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt`
  3. `silero_vad.onnx`（`1.72 MB`）：
     - 主镜像：`https://hf-mirror.com/csukuangfj/vad/resolve/main/silero_vad.onnx`
     - 备源：`https://huggingface.co/csukuangfj/vad/resolve/main/silero_vad.onnx`
* **流式下载与原子落盘**：每个文件先写入 `<name>.part`，按块（如 256KB）流式读取以实时更新字节级进度 `downloaded_mb` / `total_mb` / `progress_pct` 并响应取消信号，校验非空后 `os.replace` 为正式文件名；取消或失败时清理残余 `.part` 文件。

### 1.2 引擎状态查询、一键现场安装、取消与卸载

* **`GET /api/asr/status`** → `AsrEngineStatusOut`：
  ```json
  {
    "engine_name": "SenseVoice-Small (ONNX int8)",
    "packages_installed": false,
    "model_ready": false,
    "ready": false,
    "installing": false,
    "stage": "idle",
    "progress_pct": 0,
    "downloaded_mb": 0.0,
    "total_mb": 230.2,
    "model_name": "sensevoice-small",
    "model_size_mb": 0.0,
    "install_dir": "data/models/asr/sensevoice-small",
    "log_tail": [],
    "error": ""
  }
  ```
  * `packages_installed`：轻量探测 `importlib.util.find_spec("sherpa_onnx")` 与 `importlib.util.find_spec("av")` 均为非空；
  * `model_ready`：检查 `models/asr/sensevoice-small` 下 `model.int8.onnx`（> 1MB）、`tokens.txt`（> 1KB）、`silero_vad.onnx`（> 100KB）三者齐全；
  * `ready`：`packages_installed and model_ready`；
  * `stage`：`Literal["idle", "installing_packages", "downloading_model", "ready", "failed", "cancelled"]`；
  * `install_dir`：固定返回相对展示路径 `"data/models/asr/sensevoice-small"`，绝不泄露本机绝对用户名路径。

* **`POST /api/asr/install`**（可选体 `AsrInstallIn`: `{"model_name": "sensevoice-small"}`，默认 `"sensevoice-small"`）：
  * 若已在安装中，幂等返回当前 `AsrEngineStatusOut`；
  * 启动守护线程依次执行两步（全过程可通过 `GET /api/asr/status` 轮询进度与最近 20 行 `log_tail`）：
    1. 若缺包：调用 `[sys.executable, "-m", "pip", "install", "av>=13,<20", "sherpa-onnx"]`（`timeout=600`、实时捕获输出写入 `log_tail`、支持取消终止子进程、严禁硬编码路径！）；
    2. 若缺模型文件：按 1.1 节精准下载缺失的 3 个文件到 `models/asr/sensevoice-small`（先主镜像 `hf-mirror.com`，失败自动回退 `huggingface.co`），实时刷新 `downloaded_mb` / `total_mb` / `progress_pct`；
  * 全部完成后置 `stage="ready", progress_pct=100, installing=False`；任何异常翻译为通俗中文写入 `error` 并置 `stage="failed"`。

* **`POST /api/asr/install/cancel`** → 请求中止当前安装任务（终止 pip 子进程或中断流式下载并清理 `.part`），返回最新 `AsrEngineStatusOut`。

* **`DELETE /api/asr/model`** → 删除 `models/asr` 下已下载的本地语音模型释放磁盘空间（安装或任意转写进行中返回 HTTP 409 中文提示），返回 `AsrModelDeleteOut({"deleted": true, "freed_mb": float})`。

---

## 二、单条视频流式离线语音转字幕接口（`/api/resources/{resource_id}/transcribe*`）

* **`POST /api/resources/{resource_id}/transcribe`**（可选体 `ResourceTranscribeIn`: `{"language": "auto", "force": false}`）：
  * `language` 枚举：`Literal["auto", "zh", "en", "yue", "ja", "ko"] = "auto"`（默认 `"auto"`，自动兼容中英混讲课程如“Python 里的 async/await”或考公资料分析字母公式 `A/B`）；
  * 校验资料存在（404）、`resource_type == 'video'` 且本地视频存在（400 中文提示）；
  * 若 `force=false` 且该视频已有可用 `subtitle_path`（且硬盘文件存在），直接秒返完成态 `TranscribeJobOut(status="done", reused_existing=true, progress_pct=100, ...)`；
  * 若离线听课引擎未就绪（`not ready`），返回 HTTP 400 中文提示：`"尚未安装离线听课引擎，请先点击「一键安装精准听课引擎（约 230MB）」后再使用语音转写。"`；
  * 若该视频已有运行中转写任务，幂等返回当前 `TranscribeJobOut`；
  * 启动后台守护线程，采用 **流式低内存管线（绝不把 2 小时音频一次全读进内存！）**：
    1. 初始化 `sherpa_onnx.VadModelConfig`（`silero_vad.model = silero_vad.onnx`, `threshold = 0.5`, `min_silence_duration = 0.45`, `min_speech_duration = 0.25`, `max_speech_duration = 20.0`, `sample_rate = 16000`, `num_threads = 1`）与 `VoiceActivityDetector(vad_config, buffer_size_in_seconds=60)`；
    2. 初始化 `sherpa_onnx.OfflineRecognizer.from_sense_voice(model=model.int8.onnx, tokens=tokens.txt, language="" if language == "auto" else language, use_itn=True, num_threads=min(max((os.cpu_count() or 4) // 2, 2), 6), debug=False)`；
    3. 使用 `av.open(source_path)` 打开首个音频流 + `av.AudioResampler(format="fltp", layout="mono", rate=16000)` 逐帧解码为 `float32` 一维数组，按 `window_size = 512` 喂给 `vad.accept_waveform(...)`，并**在循环内实时排空 `while not vad.empty():`** 逐段送入 `recognizer.decode_stream(stream)`：
       - 每处理完一段立即更新 `current_sec`、`progress_pct`（基于视频总时长 `total_sec` 估算 1%～99%）与 `segment_count`，并轮询取消标志以便秒级响应取消；
       - 解码完毕调用 `vad.flush()` 处理尾段；
    4. **文本清洗与轻量防幻觉过滤（独立可单测纯函数！）**：
       - 正则剥离任何残留 SenseVoice 特殊标签（`re.sub(r"<\|[^|]+\|>", "", text)`）；
       - 丢弃空串或纯标点无效段；
       - 保留轻量防重复幻觉兜底：若完全相同的 2～18 字短句连续重复 ≥ 3 次，折叠去重只保留首尾合理段，防止异常音频噪声刷屏；
    5. 原子写入（先写 `.tmp` 再 `os.replace`）标准 UTF-8 `.srt` 到 `get_data_dir() / "transcripts" / f"res_{resource_id}.srt"`，并调用 `db_manager.update_resource(resource_id, {"subtitle_path": str(srt_path)})` 自动绑定到该视频（播放器即刻获得精准中文字幕！）。
  * 返回 `TranscribeJobOut`：
    ```json
    {
      "resource_id": 1,
      "status": "running",
      "progress_pct": 32,
      "current_sec": 780.5,
      "total_sec": 2400.0,
      "segment_count": 148,
      "reused_existing": false,
      "subtitle_path": "",
      "error": ""
    }
    ```

* **`GET /api/resources/{resource_id}/transcribe/status`** → 返回当前/最近转写任务状态 `TranscribeJobOut`（从未启动返回 `status="idle"`）。

* **`POST /api/resources/{resource_id}/transcribe/cancel`** → 请求取消当前转写任务，返回最新 `TranscribeJobOut`。

* **删除资料联动清理**：`resource_service.delete_resource(resource_id)` 删除资料后，仅当其 `subtitle_path` 位于本软件托管目录 `get_data_dir() / "transcripts"` 内（用 `Path.resolve().is_relative_to(...)` 严格校验）时，自动清理该托管 `.srt` 文件（**严禁删除用户原视频或用户自有目录下的字幕文件！**）。

---

## 三、DeepSeek & 思考型模型「思考强度」五档控制（全局默认 + 单次覆盖 + Skill 联动）

### 3.1 统一五档枚举（0 改数据库表）
* `ReasoningEffortLevel = Literal["auto", "none", "low", "high", "max"]`
  * `"auto"`（默认）：智能控费提质（根据任务类型与是否激活 V1.6 Skill 自动选档）；
  * `"none"`：显式关闭思考链（极速最省 Token）；
  * `"low"`：轻度思考（均衡、响应快、条理清晰）；
  * `"high"`：深度思考（适合复杂学科推演与高阶 Skill 复盘）；
  * `"max"`：极致思考（最高推理深度，适合数理/考公压轴硬核拆解）。

### 3.2 两级配置入口（Schema 与存储）
1. **全局模型配置层（复用 `app_settings["llm.profiles"]` JSON，0 改 L3 表）**：
   - `LlmProfileOut` 与 `LlmProfileIn` 增加 `thinking_effort: ReasoningEffortLevel = "auto"`；
   - `settings_service.py` 读写并校验 `thinking_effort`（旧配置缺省自动回落 `"auto"`）；
   - `llm_service.resolve_active_profile()` 一并返回 `"thinking_effort"`。
2. **学习舱单次任务覆盖层**：
   - `AiCabinAskIn`、`AiCabinSummarizeChunkIn`、`AiCabinSummarizeFullIn` 均追加可选字段：`thinking_effort: ReasoningEffortLevel | None = None`。

### 3.3 优先级与智能策略（`ai_service.py`）
* **档位解析优先级**：
  1. 若本次请求显式传入了非空且非 `"auto"` 的 `thinking_effort` → 采用本次请求指定档；
  2. 否则若当前激活模型配置的 `thinking_effort` 非 `"auto"` → 采用模型全局默认档；
  3. 否则进入系统 `"auto"` 智能档：
     - `cabin_summary_chunk`（长视频分段提炼）→ **`"none"`**（根治分段糊图狂烧 2 万思考 Token！）；
     - `cabin_summary_transcript` / `cabin_summary_full`（全篇复盘汇总）：
       - 当前课程关联目标**已激活 V1.6 专属 Skill** → 自动升档 **`"high"`**（充分发挥定制 Skill 的深度思维能力！）；
       - 无激活 Skill → 默认 **`"low"`**（逻辑清晰且性价比极高！）；
     - `cabin_ask`（学习舱视觉助教单次提问）→ **`"low"`**；
     - 其余普通功能（`chat` / `goal_plan` / `feynman_*` 等）→ 保持模型默认行为（不强行透传 `extra_body`）。
* **上游 `extra_body` 精确映射与自适应额度/超时**：
  * **仅对 DeepSeek 官方端点（主机名 `api.deepseek.com`）或思考型模型（`_is_reasoning_model`）在需要控制档位时传递 `extra_body`**：
    - 当 `base_url` 主机名为 `api.deepseek.com` 且有效档位为 `"none"`：`extra_body = {"thinking": {"type": "disabled"}}`；
    - 当 `base_url` 主机名为 `api.deepseek.com` 且有效档位为 `"low" | "high" | "max"`：`extra_body = {"thinking": {"type": "enabled"}, "reasoning_effort": effort}`；
    - 当非 `api.deepseek.com` 但属于 `_is_reasoning_model` 且用户显式（请求或配置）选择了 `"low" | "high" | "max"`：`extra_body = {"reasoning_effort": effort}`；
    - 非思考型模型（如 `gpt-4o-mini` / `qwen-plus`）在 `"auto"` 时**绝不传 `extra_body`**，零破坏其他 6 大厂商！
  * **按有效思考强度动态放宽 `max_tokens` 与 `timeout`（防思考截空）**：
    - `"none"`：基础 `FEATURE_MAX_TOKENS[feature]`，`timeout = 30.0s`；
    - `"low"`：`min(max(base * 2, 2000), 4096)`，`timeout = 60.0s`；
    - `"high"`：`min(max(base * 4, 4096), 6144)`，`timeout = 90.0s`；
    - `"max"`：`8192`，`timeout = 120.0s`。
  * **零翻车静默降级铁律**：
    - `_invoke_completion` 新增可选关键字参数 `extra_body: dict[str, Any] | None = None`（仅非空时传入 `_invoke_completion` 与 `client.chat.completions.create(...)`，确保旧单测 6 参数 monkeypatch 100% 兼容！）；
    - 若携带 `extra_body` 请求被上游返回 400 / 422 / `bad_request`，**必须优先剥离 `extra_body` 静默重试 1 次**，再走 `vision_unsupported` 或错误分类。

---

## 四、学霸级「精准听课全篇复盘」模式 `video_transcript`

* 扩展 `AiCabinSummarizeMode = Literal["video_single", "video_chunks", "video_transcript", "pdf_range"]`；
* `AiCabinSummarizeFullIn` 追加：
  * `extra_images: list[str] = Field(default_factory=list, max_length=2)`（可选附带 **最多 2 张** 精选 `2×2` 高清板书终态图，每张 ≤ 1.5MB，单图每格 `525×294` 面积放大 4 倍，用于校准公式与同音字）；
  * `thinking_effort: ReasoningEffortLevel | None = None`。
* **`video_transcript` 后端执行逻辑**：
  1. `FEATURE_MAX_TOKENS` 新增 `"cabin_summary_transcript": 2200`；
  2. 调用升级后的 `resource_service.extract_subtitle_range(..., max_chars=14000, max_segments=800)` 从选定区间（默认全片）提取完整带 `[MM:SS]` 锚点逐字稿（当台词超长时按时间等间隔均匀采样，确保开头、中段、结尾全覆盖，绝不截丢后半节课！）；若无可用字幕返回 HTTP 400 中文提示引导先转写或挂载字幕；
  3. 合并 `image_data_url`（如有）与 `extra_images`（校验图片 data URL 与大小，总计最多 2 张高清 `2×2` 板书终态图；无图时纯文本直出，**兼容 DeepSeek / Gemini / Qwen / GPT-4o / Ollama 全部模型**）；
  4. 采用 **「学霸自我复盘讲义 + 三路视觉校准语音」专用 System Prompt**：
     - 明确**视觉校准语音铁律**：若口述逐字稿出现同音错别字（如把“基期量/拉动增长率”误听为同音词），以高清板书终态图和配套 PDF 讲义中的准确术语与公式为准自动纠偏；
     - 严禁满屏输出“字迹较密建议复核”废话；
     - 严格输出可直接合上视频背诵复盘的四段 Markdown 讲义：
       * `### 课程核心脉络与考情定位`
       * `### 完整知识点与解题方法论（带时间轴）`（按逻辑章节而非流水账组织，每节写清「识别特征 → 公式/推导/步骤 → 实操口诀」，配准确 `[MM:SS]` 跳转锚点）
       * `### 核心公式、速算口诀与易错红线`
       * `### 自我复盘检验（3 道自测题与答案要点）`
  5. 叠加配套 PDF 讲义与 V1.6 专属 Skill；成功后写入 `save_summary_cache` 持久化缓存（在 `context_used` 中透明标注使用的字幕条数、板书校准图张数及本次思考强度档位！）。
