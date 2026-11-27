# AI Study Core · 方案 B 总体架构与分期研发规划书（v4.0 正式定稿）

> **唯一项目主目录**：`<repo-root>`（`CoveStudy`）  
> **当前代号**：`AI Study Core`（由唯一配置文件 `app/config/app_brand.json` 托管，后期定正名后一键全局覆盖）  
> **技术架构**：方案 B —— `React + TypeScript + Tailwind CSS` 前端 + `Python FastAPI + SQLite` 后端 + `PyWebView` 桌面壳  
> **文档状态**：**v4.0 正式定稿生效**（配套契约见 `docs/contracts/PHASE1_API.md`，最高宪章见 `.agents/rules/project_constitution.md`）

---

## 一、产品重新定位与核心设计哲学

### 1.1 产品定位
一款面向所有自学者的**开源、纯净、零耗能个人桌面学习伴侣**（考研 / 考公 / 考证 / 外语 / 编程 / 职业技能 / 深度阅读全适用，绝不写死任何单一职业或考试流程）。

### 1.2 四大核心产品哲学（构建不可替代的竞争力）
1. **离线本体 90 分，AI 是精准增压器**：不配置 API Key、完全断网时，软件依然是高颜值、秒开、流畅的完整学习驾驶舱；接入大模型后，AI 精准嵌入**「30 秒计划拆解 → 极低 Token 内容提取与费曼验收 → 学习周报诊断」**三个高痛点节点，绝不做套壳闲聊框。
2. **精美大厅 + 零耗能启动（终结“排完计划就累了”）**：
   * 保留四时段主视觉大厅的仪式感与美学温度，同时在大厅内无缝融入**「上次学到哪 · 一键续学」**主行动入口；
   * 规划层强制**最多两层结构**（目标 → 极简行动项），AI 帮你出方案你只管勾删；首页**今日限流 1~3 件小事**，未完成温和顺延不打焦虑红字；
   * 专注钟支持**「15 分钟低门槛热身 → 到点不打断平滑转为正计时心流」**，彻底消灭拖延阻力。
3. **防分心沉浸闭环与真实证据链**：
   * 通过「本地视频/PDF 原生学习舱 + WebView2 学习版 Via 净化窗 + 外部客户端侧边伴学吸附」三位一体隔离浏览器诱惑；
   * 升级 42 格农历/节假日日历为**「学习时光机」**，点击任意历史日期即可回看当日专注记录、推进目标与费曼认知卡，形成看得见的成长正反馈。
4. **严防臃肿 + 预留开源 MOD 基因**：
   * 侧边栏核心常驻入口**严格锁定在 3~4 个**；
   * 拒绝将闪卡、错题本、重型知识库硬塞进核心常驻区，改为从第 1 天采用模块注册表解耦架构，待核心体验成熟后开放**双层插件/MOD 生态**（让用户可自行或借助 AI 开发专属插件挂载）。

---

## 二、方案 B 总体技术架构

### 2.1 系统分层架构图

```mermaid
flowchart TB
    subgraph Shell["桌面窗口外壳 (Desktop Shell)"]
        BAT["start_app.bat (CP936+CRLF)"] --> LAUNCH["desktop_launcher.py (PyWebView / Edge --app)"]
        LAUNCH -.->|Phase 3 可选| PUREWIN["纯净防分心学习窗 (独立 WebView2 + 净化规则)"]
    end

    subgraph Frontend["现代静态前端 (React + Vite + TypeScript + Tailwind CSS)"]
        TOKENS["设计令牌皮肤引擎 (3套预设 + 自定义壁纸/主色 + custom.css)"]
        REG["前端模块注册表 (导航 / 首页卡片 / 预留 MOD 槽位)"]
        PAGES["核心页面: 首页大厅与日历 | 目标与计划 | AI 伴学 | 沉浸专注 | 设置中心"]
        TOKENS --> PAGES
        REG --> PAGES
    end

    subgraph Backend["本地 Python 后端 (FastAPI + Uvicorn + Pydantic)"]
        API["REST API + SSE 流式接口 + 静态前端托管"]
        BRAND["app_brand.json (唯一品牌配置真源)"]
        CORE["核心复用引擎: db_manager.py | lunar_calendar.py | cn_holidays.py"]
        LLM["新版多厂商模型路由 (OpenAI 兼容 + 心跳写入 + 极低 Token 预处理)"]
        API --> BRAND
        API --> CORE
        API --> LLM
    end

    subgraph Data["本地用户数据主权区 (app/data/)"]
        DB[("ai_study.db (SQLite WAL)")]
        HOL["holidays/*.json"]
        CSS["custom.css (可选极客外挂皮肤)"]
        PLUGINS["plugins/ (V2.x MOD 扩展目录)"]
    end

    LAUNCH -->|加载 127.0.0.1:空闲端口| API
    API -->|托管编译产物 dist/| Frontend
    Frontend <-->|强契约 JSON / SSE| API
    CORE --> DB
    CORE --> HOL
    API -.-> CSS
```

### 2.2 现有资产零浪费复用与平滑迁移策略
* **100% 原样或微调复用**：
  * `app/data/ai_study.db`（历史 `focus_sessions` 数据无损继承）
  * `app/data/holidays/`（法定节假日缓存）
  * `app/assets/img/hero_bg_*_1600x520.webp`（四时段主视觉插画，直接作为 HTTP 静态资源零编码加载，彻底告别 base64）
  * `db_manager.py`、`lunar_calendar.py`、`cn_holidays.py`（核心纯 Python 底座迁移至 `backend/core/`，注意路径定位从 `parents[1]` 修正为 `parents[2]` 以精确指向 `app/`）
  * `desktop_launcher.py` & `start_app.bat`（拉起命令从 `streamlit run` 升级为 `uvicorn backend.main:app`，冷启动由 3~6 秒缩短至 **1 秒内**）
* **旧骨架安全退场策略**：
  * 在 **Phase 1 全量验收通过前**，原 `app/src/`（Streamlit 基线 `v3_reset_skeleton`）保持只读留存作为视觉与功能对照；Phase 1 验收通过并封存新黄金基线后，再归档或清理旧 `src/` 与 `streamlit` 依赖。

### 2.3 目标目录结构蓝图（`app/`）

```text
CoveStudy/
├── .agents/rules/project_constitution.md       # 新版工程宪章（v2.0 正式定稿）
├── docs/                      # 主脑文档、契约、审阅与自动化巡检工具
└── app/
    ├── config/
    │   └── app_brand.json                      # 【唯一真源】软件名、窗口标题、标语、版本号
    ├── assets/img/                             # 四时段默认大厅插画
    ├── data/
    │   ├── ai_study.db                         # 本地 SQLite 数据库（WAL 模式）
    │   ├── holidays/                           # 法定节假日 JSON 缓存
    │   ├── uploads/                            # 用户自定义大厅壁纸等本地资源
    │   └── custom.css                          # （可选）开源极客自定义样式外挂
    ├── backend/                                # Python FastAPI 后端
    │   ├── __init__.py
    │   ├── main.py                             # FastAPI 入口、路由挂载、前端 dist 与静态资源托管
    │   ├── schemas.py                          # Pydantic 强类型请求/响应契约
    │   ├── core/
    │   │   ├── __init__.py
    │   │   ├── brand.py                        # 读取 app_brand.json
    │   │   ├── db_manager.py                   # SQLite 底座（动态响应 AI_STUDY_DB_PATH 隔离）
    │   │   ├── lunar_calendar.py               # 1900–2099 农历算法（原样继承）
    │   │   └── cn_holidays.py                  # 法定节假日引擎（修正 parents[2]）
    │   ├── services/
    │   │   ├── __init__.py
    │   │   ├── calendar_service.py             # 42 格月历数据聚合（农历/休班/专注环/里程碑）
    │   │   └── llm_service.py                  # 全新多模型接入路由、测速与心跳日志（T1.5）
    │   ├── routers/                            # 按模块拆分的轻量 API 路由
    │   └── tests/                              # pytest 自动化接口测试（强制临时库隔离）
    ├── frontend/                               # React + Vite + TypeScript + Tailwind 前端
    │   ├── package.json
    │   ├── vite.config.ts
    │   └── src/
    │       ├── styles/themes.css               # 设计令牌皮肤引擎（晨光手账 / 极简白昼 / 静谧深空）
    │       ├── types/api.ts                    # 与后端 schemas.py 严格对齐的 TS 类型
    │       ├── registry/modules.ts             # 侧边栏路由与首页卡片注册表（为 MOD 预留槽位）
    │       ├── api/client.ts                   # 统一本地 API 请求层与通俗中文错误处理
    │       ├── components/                     # 侧边栏、毛玻璃大厅、42格日历、番茄钟、设置抽屉
    │       └── pages/                          # HomePage / GoalsPage(P2) / CopilotPage(P2) / CabinPage(P3)
    ├── desktop_launcher.py                     # PyWebView 桌面窗口壳（读取 app_brand.json 标题）
    ├── start_app.bat                           # Windows 无黑框启动器（CP936 + CRLF）
    └── src/                                    # [过渡期只读保留] 原 Streamlit 骨架对照，Phase 1 验收后移除
```

---

## 三、三大底层基础设计（Phase 1 第 1 天建好，绝不返工）

### 3.1 唯一品牌配置真源（`config/app_brand.json`）
* 集中定义：`code_name`、`display_name`、`window_title`、`tagline`、`version`。
* 后端暴露 `GET /api/brand`，`desktop_launcher.py` 直接读取 `window_title`，前端侧边栏、页签标题、关于页全部动态读取——**后期定正名只需改 1 个 JSON 文件，零遗漏覆盖。**

### 3.2 设计令牌皮肤引擎（3 套开箱风格 + 高自定义化）
* **同一套精雕细琢的 React 组件结构**，通过 CSS 变量实现零闪屏秒切：
  1. **`warm-paper`（晨光手账）**：柔和护眼米白纸感 + 温润天蓝/暖木点缀 + 舒展大圆角；
  2. **`minimal-crisp`（极简白昼）**：纯净灰白高留白 + 极细边框 + Notion/Apple 冷静生产力感；
  3. **`quiet-dark`（静谧深空）**：低对比护眼暗色 + 柔和质感，深夜沉浸无刺眼感。
* **可控自定义能力**（存于 `app_settings`）：
  * 可视化面板：一键切 3 套预设皮肤、换主强调色、上传自定义大厅背景图（保留四时段自动切换默认插画）、调节排版松紧度/字号；
  * 开源极客口：后端 `GET /api/theme/custom.css` 自动检测 `data/custom.css`，存在时注入页面尾部。

### 3.3 模块注册表与未来 MOD 预留槽位
* 前端侧边栏菜单、首页右侧卡片区均通过 `registry/modules.ts` 数据驱动渲染；
* 后端大模型工具与提示词策略通过服务注册表管理；
* Phase 1~2 零额外维护负担，V2.x 开放插件时自然承接 **L1 轻技能包（提示词/Python 脚本）** 与 **L2 UI 微模块 MOD（如闪卡、错题本）**。

---

## 四、数据库演进路线（所有 L3 表变更逐期确认后落地）

| 阶段 | 涉及表 | 说明与兼容性 |
| :---: | :--- | :--- |
| **Phase 1（无需改表！）** | 沿用现有 3 表：`focus_sessions` / `app_settings` / `llm_call_log` | **零破坏继承**历史专注记录；在 `app_settings` 规范化存储外观（`ui.*`）、专注（`focus.*`）及多厂商模型配置（`llm.profiles` / `llm.active_profile_id`） |
| **Phase 2（L3 待批预览）** | 新增 `study_goals`、`goal_tasks`、`study_reflections` | 承载极简两层目标清单（打通 `focus_sessions.task_id`）、收工极简小结与 AI 费曼认知卡，点亮日历里程碑色条与当日快照 |
| **Phase 3（L3 待批预览）** | 新增 `study_resources`、`resource_notes` | 承载本地视频/PDF 断点记忆、时间戳/页码笔记及网页课程白名单与净化规则 |

---

## 五、三期里程碑详细拆解

### Phase 1：V1.0 换壳筑基 · 精致大厅（当前施工期）
**阶段目标**：跑通方案 B 全栈链路，1:1 承接并全面超越原 4 大保留骨架的颜值与流畅度，交付一款秒开、可切换 3 套皮肤、自带完善设置中心与多模型 API 接入的纯净桌面基础版。

| 工单编号 | 工单名称 | 核心交付内容 | 推荐执行模型 |
| :---: | :--- | :--- | :---: |
| **`T1.1`** | **FastAPI 后端底座与核心迁移** | 搭建 `backend/`、`app_brand.json`，迁移 `db_manager`/`lunar_calendar`/`cn_holidays`，按 `docs/contracts/PHASE1_API.md` 实现全部基础 REST API + `pytest` 隔离库测试 | **`dsv4.1flash1017`**（WorkBuddy 跨平台执行） |
| **`T1.2`** | **前端工程与设计令牌皮肤骨架** | 搭建 `frontend/`（Vite+React+TS+Tailwind），实现 3 套预设皮肤令牌 + `custom.css` 加载口 + 折叠/展开丝滑侧边栏 + 左下设置入口/API 四色状态灯 + 右上常驻专注按钮 | **`Gemini 4 Hydrogen`** |
| **`T1.3`** | **精美四时段大厅与升级版日历** | 复刻并升级美学大厅 Hero（宽敞视觉 + 毛玻璃打卡/占位/一键启动）+ 42 格交互月历（农历/休班/专注满环/悬停与点击当日记录明细/年月直跳/预留里程碑色条）+ 右侧概览栏 | **`Gemini 4 Hydrogen`** |
| **`T1.4`** | **升级版沉浸专注工作台** | 右上角全局唤起全屏专注台：丝滑 SVG 环形计时 + 自定义时长（25/45/60/90 分钟）+ **15 分钟热身到点平滑转正计时** + 暂停/继续 + 后端权威反算与刷新断线恢复 | **`Gemini 4 Neon`**（新开施工窗） |
| **`T1.5`** | **设置中心 + 多模型接入 + 桌面壳切换与总验收** | 子单 `T1.5a`（`Gemini 4 Neon`）：全新设置面板 UI + 多厂商模型路由/测速联通状态灯 + 自定义壁纸上传；<br>子单 `T1.5b`（`dsv4.1flash1017`）：`desktop_launcher.py` 切 Uvicorn + `brain_audit_tool.py` 适配双门禁 + 全量质检报告 | **`Neon` + `dsv4.1flash1017` 分段** |

### Phase 2：V1.5 零耗能目标闭环 · 低 Token AI 费曼验收
* **极简目标与路线**：多学习目标管理（两层上限）、截止里程碑自动点亮日历色条、AI 30 秒生成计划（用户只做勾删选择题）、首页「今日限流 1~3 件事」+ 未完成温和顺延 + 大厅「一键续学」。
* **专注收工与 AI 费曼验收**：专注结束弹出 10 秒轻量收工卡（可选填 2 句大白话心得）→ 一键触发 AI 费曼追问（1~2 个核心检验问题）→ 沉淀为结构化「认知卡」挂入目标与日历。
* **学习时光机日历**：点击任意历史日期弹出右侧抽屉，展示当日专注轨迹、推进目标与费曼认知卡；AI 伴学页支持绑定当前目标上下文答疑与每周复盘。

### Phase 3：V2.0 沉浸学习舱 · 防分心王牌 + MOD 生态开放
* **本地视频/PDF 原生学习舱**：HTTP Range 流式播放本地视频 + 原生 PDF 阅读器、自动断点记忆、一键打时间戳/页码笔记、Python 后端极低 Token 预处理（字幕/PDF 纯文本/单帧轻 OCR）直连右侧 AI 助教与费曼验收。
* **网页课防分心纯净窗 & 外部软件侧边伴学**：基于 WebView2 推出“学习版 Via”无地址栏独立学习窗（支持网站去推荐流净化规则 + 持久化登录）；面向外部加密客户端推出一键缩窄**侧边精简伴学模式**（专注钟 + 速记 + 区域截图问 AI）。
* **开源 MOD/插件生态开放**：基于 Phase 1~2 预留的注册表，正式发布《MOD 开发规范文档》与示例模板（开放 L1 AI 技能插件 + L2 UI 功能微页面 MOD），让用户可借助 AI 自由开发闪卡、错题本等扩展装入 `data/plugins/`。

---

## 六、多 Agent 分工与 Token 成本治理规范（正式定稿）

### 6.1 三档模型编队矩阵（2 核极简编队 + 阶段末 1 次临时质检）

| 档位 | 指定模型 | 角色定位 | 会话生命周期 | 负责范围与省流铁律 |
| :---: | :--- | :--- | :---: | :--- |
| **T1** | **`Gemini 4 Neon`** | 🧠 **唯一常驻主脑** | 长期常驻（严格控瘦上下文） | 架构决策、契约制定、出具带模型档位标注的成品派工单、终审验收与疑难救火。**严禁在主脑窗内贴大段源码和低级调试日志。** |
| **T2** | **`Gemini 4 Hydrogen`** | 🎨 **中强主力施工员** | **一工单一新窗**（验收即关） | 视觉审美定调、3 套皮肤令牌、复杂前端微交互（大厅/42 格日历/专注钟状态机/设置面板）、核心 AI 路由与 Phase 2~3 核心互动模块。 |
| **T3** | **`dsv4.1flash1017`**（WorkBuddy 等跨平台调用） | ⚡ **高速省钱施工员 & 阶段质检员** | **一工单一新窗**（验收即关） | 高确定性后端接口包装（`T1.1`）、常规 CRUD、启动脚本与巡检工具升级、`pytest` 自动化测试、中文注释补全、文档整理，以及每个 Phase 末的独立红线质检。 |

### 6.2 跨平台协同防踩坑 4 条铁律
1. **先契约、后派单**：所有跨平台派工必须引用 `docs/` 下的正式接口契约文件（如 `docs/contracts/PHASE1_API.md`），彻底杜绝跨模型字段名猜错。
2. **一单明确一模型**：主脑输出的每张成品派工提示词顶部必须强制声明「**推荐模型档位 + 选型理由 + 允许修改文件白名单 + 严禁触碰红线 + 自检命令**」。
3. **短命会话防上下文腐烂**：每完成一张子工单（如 `T1.1`）并通过自检，立刻关闭该施工窗，切回主脑验收；下一张工单（`T1.2`）开启全新空白窗，严禁把 3 张工单塞在同一个施工窗里滚雪球。
4. **外部平台目录隔离**：外部 AI 平台在仓库根目录生成的记忆/配置文件夹（如 `.workbuddy/`）受保护不误删，统一加入 `.gitignore` 屏蔽。
5. **文件化完工交接**：施工 Agent 完工后一律把汇报写入 `docs/reviews/HANDOFF_<工单号>.md`，彻底告别手动复制复杂表格；负责人只需回主脑一句“`<工单号>` 跑完了，请验收”。
