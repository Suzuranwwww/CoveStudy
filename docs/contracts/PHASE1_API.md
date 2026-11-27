# Phase 1 前后端强契约规范 (`05_PHASE1_API_CONTRACT`)

> **适用工单**：`T1.1`（FastAPI 后端实现）~ `T1.5`（前端联调与设置/大模型接入）  
> **单一真源原则**：后端 `backend/schemas.py` 与前端 `frontend/src/types/api.ts` 必须严格 1:1 遵守本文档定义的路径、字段名、类型与默认值；如需变更字段，必须先经主脑更新本文档。  
> **通用错误处理规范**：所有非 2xx 业务错误返回 JSON `{"detail": "通俗中文错误提示"}`，前端直接向用户展示友好中文提示，禁止裸抛英文堆栈。

---

## 一、品牌配置真源（`02_AI_Copilot_App/config/app_brand.json`）

初始默认文件内容：
```json
{
  "code_name": "AI Study Core",
  "display_name": "AI Study Core",
  "window_title": "AI Study Core · 个人沉浸学习伴侣",
  "tagline": "把宏大的学习愿望，拆成今天就能落地的专注时光",
  "version": "1.0.0-alpha"
}
```

### `GET /api/brand`
返回上述完整 JSON 对象（字段：`code_name`, `display_name`, `window_title`, `tagline`, `version`）。

---

## 二、健康检查与静态资产

### `GET /api/health`
用于 `desktop_launcher.py` 启动探活与冒烟测试：
```json
{
  "status": "ok",
  "version": "1.0.0-alpha",
  "db_ready": true
}
```

### 静态资源挂载约定
* `/assets/*` → 映射 `02_AI_Copilot_App/assets/`（用于直接加载四时段插画 `/assets/img/hero_bg_morning_1600x520.webp` 等，不再转 base64）
* `/uploads/*` → 映射 `02_AI_Copilot_App/data/uploads/`（用户自定义大厅壁纸，目录不存在时自动创建）
* `GET /api/theme/custom.css` → 若 `02_AI_Copilot_App/data/custom.css` 存在，以 `text/css; charset=utf-8` 返回内容；否则返回空字符串 `""`（HTTP 200，绝不报 404）。
* 生产态静态前端：若 `02_AI_Copilot_App/frontend/dist/index.html` 存在，FastAPI 挂载前端静态资源并对非 `/api/`、`/assets/`、`/uploads/` 路径回退 `index.html`；开发态前端由 Vite（5173）代理 `/api`、`/assets`、`/uploads` 到后端（8501）。

---

## 三、首页汇总与日历模块

### `GET /api/home/summary`
返回首页大厅与右侧概览卡所需的实时汇总数据：
```json
{
  "streak_days": 3,
  "today_focus_mins": 45,
  "total_focus_mins": 420,
  "completed_sessions": 5,
  "total_sessions": 6,
  "daily_goal_mins": 90,
  "active_session": null
}
```
* 说明：
  * `daily_goal_mins` 从 `app_settings["focus.daily_goal_mins"]` 动态读取（默认 `90`，合法范围 `15`~`720`）；
  * `active_session`：若当前存在 `ended_at IS NULL` 的未结束专注记录，返回最新一条 `{id, task_id, started_at, planned_mins}`，否则返回 `null`（供前端刷新页面后自动恢复专注计时）。

### `GET /api/calendar/month?year=2026&month=11`
校验 `1900 <= year <= 2099`、`1 <= month <= 12`（越界返回 422 中文提示）。固定返回 **42 格**（周一为每周第一天，补齐前后跨月日期）：
```json
{
  "year": 2026,
  "month": 11,
  "holiday_covered": true,
  "daily_goal_mins": 90,
  "days": [
    {
      "date": "2026-10-26",
      "day": 26,
      "in_current_month": false,
      "is_today": false,
      "is_weekend": false,
      "lunar_label": "十七",
      "is_festival": false,
      "holiday_type": "",
      "holiday_name": "",
      "focus_mins": 0,
      "completed_sessions": 0,
      "goal_progress": 0.0,
      "milestones": []
    }
  ]
}
```
* 字段约定：
  * `holiday_type`：`""`（普通日）/ `"off"`（法定休）/ `"work"`（调休班）
  * `goal_progress`：`min(round(focus_mins / daily_goal_mins, 4), 1.0)`（浮点 `0.0` ~ `1.0`，供前端画专注完成圆环）
  * `milestones`：Phase 1 固定返回 `[]`（预留结构 `[{id, title, color}]`，Phase 2 接入目标截止日后无缝点亮色条）。

### `GET /api/calendar/day/{date_str}`（格式 `YYYY-MM-DD`）
点击日历任意一天查看当日明细（为 Phase 2「学习时光机」打底）：
```json
{
  "date": "2026-11-24",
  "lunar_label": "十五",
  "is_festival": false,
  "holiday_type": "",
  "holiday_name": "",
  "total_focus_mins": 45,
  "completed_sessions": 1,
  "sessions": [
    {
      "id": 12,
      "task_id": null,
      "started_at": "2026-11-24 20:00:00",
      "ended_at": "2026-11-24 20:45:00",
      "planned_mins": 45,
      "actual_mins": 45,
      "completed": true
    }
  ]
}
```

---

## 四、沉浸专注计时模块

### `POST /api/focus/start`
请求体：
```json
{
  "planned_mins": 45,
  "task_id": null
}
```
响应体（HTTP 200）：
```json
{
  "id": 15,
  "task_id": null,
  "started_at": "2026-11-24 21:00:00",
  "planned_mins": 45
}
```
* 约束：`planned_mins` 限制在 `1`~`1440` 分钟（默认 `45`；前端支持 15 分钟热身、25/45/60/90 分钟预设）；若数据库中已有未结束的旧会话，可允许并存或由前端先提示恢复，由 `session_id` 精确标识本次会话。

### `POST /api/focus/{session_id}/end`
请求体：
```json
{
  "completed": true
}
```
响应体（HTTP 200；若 `session_id` 不存在返回 404 中文提示）：
```json
{
  "id": 15,
  "task_id": null,
  "started_at": "2026-11-24 21:00:00",
  "ended_at": "2026-11-24 21:18:10",
  "planned_mins": 15,
  "actual_mins": 19,
  "completed": true
}
```
* 严守红线 `T-06`：`actual_mins` 必须完全由后端依据本地起止时间戳 `ceil(seconds / 60)` 反算且重复调用幂等，前端传参不得篡改。

---

## 五、系统设置、外观偏好与大模型连接状态

### `app_settings` 规范化键名约定（Phase 1）
| Key | 类型 / 合法值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `ui.theme` | `"warm-paper"` \| `"minimal-crisp"` \| `"quiet-dark"` | `"warm-paper"` | 3 套预设皮肤 |
| `ui.accent` | HEX 色值，如 `"#0ea5e9"` | `""`（跟随预设默认主色） | 自定义主强调色 |
| `ui.density` | `"comfortable"` \| `"compact"` | `"comfortable"` | 排版松紧度 |
| `ui.hero_bg_mode` | `"auto-time"` \| `"custom"` | `"auto-time"` | 自动四时段插画 / 用户自定义壁纸 |
| `ui.hero_custom_bg` | 相对 URL，如 `"/uploads/hero_custom.webp"` | `""` | 用户自定义大厅壁纸路径 |
| `focus.daily_goal_mins` | 整数字符串 `15`~`720` | `"90"` | 每日专注目标分钟数 |
| `focus.default_mins` | 整数字符串 `5`~`180` | `"25"` | 专注台默认预设时长（热身模式单独固定 15 分钟按钮） |
| `llm.profiles` | JSON 数组字符串 | `"[]"` | 多厂商模型配置列表（详见下方） |
| `llm.active_profile_id` | 字符串 ID | `""` | 当前启用的模型配置 ID |

### `GET /api/settings` & `PUT /api/settings`
* `GET /api/settings` 返回结构化聚合对象（**严禁将明文 `api_key` 直接明文裸返前端列表时未脱敏？注意：本地单机软件允许在编辑态回填或脱敏显示，T1.1 先统一返回脱敏字段 `api_key_masked` + `has_api_key` 标志，写入时仅当用户传入非空新 `api_key` 才覆盖原密钥，更安全！**）：
```json
{
  "ui": {
    "theme": "warm-paper",
    "accent": "",
    "density": "comfortable",
    "hero_bg_mode": "auto-time",
    "hero_custom_bg": ""
  },
  "focus": {
    "daily_goal_mins": 90,
    "default_mins": 25
  },
  "llm": {
    "active_profile_id": "",
    "profiles": [
      {
        "id": "deepseek-default",
        "name": "DeepSeek 官方",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-chat",
        "has_api_key": true,
        "api_key_masked": "sk-****1234"
      }
    ]
  }
}
```
* `PUT /api/settings`：支持局部更新（只传 `ui`、`focus` 或 `llm` 任一区块即可），更新后返回最新的完整 `GET /api/settings` 结构。
  * 在 `PUT /api/settings` 更新 `llm.profiles` 时，单项允许携带可选字段 `api_key`：若传了非空字符串则更新保存，若未传或为空字符串则保留原已存密钥（新增 profile 时若未填 key 则存空，兼容本地 Ollama 无需 key）。

### `GET /api/llm/health`
驱动侧边栏左下角四态 API 健康灯：
```json
{
  "status": "off",
  "configured": false,
  "active_profile_name": "",
  "active_model": "",
  "last_ok": null,
  "last_ts": null,
  "last_latency_ms": null,
  "last_error_code": "",
  "last_model": ""
}
```
* `status` 四态映射规则（后端统一算好，前端直接消费）：
  * `"off"`：未配置有效模型（无激活 profile，或非 Ollama 渠道缺少 `api_key` / 缺少 `base_url` / `model`；同时兼容旧 `app_settings.api_key`）
  * `"idle"`：已配置有效模型，但 `llm_call_log` 尚无记录
  * `"on"`：已配置且最近一次调用 `ok == True`
  * `"bad"`：已配置且最近一次调用 `ok == False`

### `POST /api/llm/test`（`T1.1` 先提供契约占位或真实连通实现，`T1.5` 完善全厂商联调）
请求体（可选传入待测试配置，未传则测试当前激活配置）：
```json
{
  "profile_id": null,
  "base_url": null,
  "api_key": null,
  "model": null,
  "provider": null
}
```
响应体（必须带 `timeout=15s` 与异常捕获，无论成功失败均写入 `llm_call_log`，绝不抛 500 崩溃）：
```json
{
  "ok": true,
  "latency_ms": 420,
  "model": "deepseek-chat",
  "message": "连接成功，模型响应正常（耗时 420ms）",
  "error_code": ""
}
```

### `GET /api/data/export`（本地数据一键 JSON 备份，T1.1 一并实现极简版）
导出用户全部非敏感学习数据（`focus_sessions`、非密钥类 `ui`/`focus` 设置、不含明文 `api_key`），返回 JSON 下载响应，保障开源用户本地数据主权。

### `POST /api/theme/hero-wallpaper` & `DELETE /api/theme/hero-wallpaper`（`T1.5a` 补充契约）
* **`POST /api/theme/hero-wallpaper`**（`multipart/form-data`，文件字段名 `file`）：
  * 仅允许 `.webp` / `.png` / `.jpg` / `.jpeg` 图片，文件大小上限 **8MB**（不合法返回 400/422 通俗中文 `detail`）；
  * 写入 `db_manager.get_data_dir() / "uploads" / f"hero_custom_{时间戳}{ext}"`（自动清理旧 `hero_custom_*` 文件防止堆积，并确保 `/uploads/{filename}` 动态读取 `db_manager.get_data_dir() / "uploads"` 以保证测试 100% 隔离）；
  * 自动持久化 `ui.hero_bg_mode = "custom"` 与 `ui.hero_custom_bg = "/uploads/{filename}"`，返回：
    ```json
    {
      "url": "/uploads/hero_custom_1764000000.webp",
      "ui": {
        "theme": "warm-paper",
        "accent": "",
        "density": "comfortable",
        "hero_bg_mode": "custom",
        "hero_custom_bg": "/uploads/hero_custom_1764000000.webp"
      }
    }
    ```
* **`DELETE /api/theme/hero-wallpaper`**：清理 `uploads/hero_custom_*` 文件并将设置恢复为 `ui.hero_bg_mode = "auto-time"`、`ui.hero_custom_bg = ""`，返回 `{"ui": UiSettingsOut}`。

---

## 六、后端开发与测试隔离红线（给 `T1.1` 施工员的硬要求）

1. **路径修正铁律**：`db_manager.py` 与 `cn_holidays.py` 迁移至 `02_AI_Copilot_App/backend/core/` 后，项目应用目录必须使用 `Path(__file__).resolve().parents[2]`（指向 `02_AI_Copilot_App/`），严禁误写到 `backend/data/`！
2. **动态隔离数据库**：`db_manager.py` 的数据库连接函数必须每次动态读取 `os.environ.get("AI_STUDY_DB_PATH")`（若未设置再回落到 `APP_DIR / "data" / "ai_study.db"`），并在路径变化时自动重新执行建表初始化，确保 `pytest` 切换临时库 100% 绝对隔离、绝不触碰真实 `ai_study.db`。
3. **不碰原 `src/`**：`T1.1` 只在 `02_AI_Copilot_App/backend/` 和 `02_AI_Copilot_App/config/` 新建与编辑文件，**严禁修改或删除 `02_AI_Copilot_App/src/`**！
4. **本地 CORS 放行**：开发态允许 `http://localhost:5173` 与 `http://127.0.0.1:5173` 跨域访问，方便前端 Vite 热更新开发。
