<div align="center">

# CoveStudy · 伴学湾

**温暖、低摩擦、反内耗的开源个人桌面学习伴侣**

[![Version](https://img.shields.io/badge/version-v2.1.0-227ead.svg)](app/config/app_brand.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-1e8755.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776ab.svg)](app/requirements.txt)
[![React](https://img.shields.io/badge/React-19%20%2B%20TypeScript-61dafb.svg)](app/frontend/package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20Desktop-0078d4.svg)](#三快速开始与安装运行)

*把宏大的学习愿望，拆成今天就能落地的专注时光。*  
*离线本体 90 分独立可用 · 数据 100% 归属本机 · 极低 Token AI 精准增压 · 强沙箱 MOD 扩展生态*

</div>

---

## 目录

- [一、为什么做 CoveStudy？](#一为什么做-covestudy)
- [二、V2.1.0 核心特色全景](#二v210-核心特色全景)
- [三、快速开始与安装运行](#三快速开始与安装运行)
- [四、特色教学：MOD 插件使用与 5 分钟开发指南](#四特色教学mod-插件使用与-5-分钟开发指南)
- [五、个性化定制：三套护眼皮肤、全局壁纸裁剪与外挂 CSS](#五个性化定制三套护眼皮肤全局壁纸裁剪与外挂-css)
- [六、技术架构与项目结构](#六技术架构与项目结构)
- [七、隐私安全、合规边界与免责声明](#七隐私安全合规边界与免责声明)
- [八、开源协议与致谢](#八开源协议与致谢)

---

## 一、为什么做 CoveStudy？

大多数学习软件要么把界面堆成密密麻麻的表格与小红点，让人**还没开始学就先内耗透支**；要么把用户的笔记和记录全部锁在云端并收取昂贵订阅费。

**CoveStudy** 面向所有自学者（考研 / 考公 / 考证 / 外语 / 编程 / 职业技能 / 深度阅读全适用，绝不绑定单一学科），坚持四条朴素的产品哲学：

1. **离线本体 90 分，AI 是精准增压器**：不填 API Key、完全断网时，它依然是一台秒开、安静、完整的桌面学习驾驶舱；接入任意 OpenAI 兼容大模型（DeepSeek / 阿里云百炼 / Gemini / OpenAI / 本地 Ollama 等）后，AI 精准嵌入「拆计划 → 视觉/听课答疑 → 费曼验收 → 复盘周报 → 原子拆闪卡」，拒绝套壳闲聊与无效烧 Token。
2. **零耗能启动，拒绝焦虑红字**：规划强制两层（目标 → 极简行动项），首页每日限流 **1~3 件小事**，未完成温和顺延绝不标红惩罚；专注钟支持「15 分钟低门槛热身 → 到点不打断无缝转为正计时心流」。
3. **100% 本地数据主权**：所有学习记录与设置存于本机 SQLite（WAL 模式），API Key 仅保留在本机，支持随时一键导出不含密钥的完整 JSON 备份。
4. **核心极简防臃肿 + 强沙箱 MOD 基因**：主侧边栏永久锁定 4 个核心入口（首页 / 目标与计划 / AI 伴学 / 学习舱）；闪卡等垂直工具以强沙箱 MOD 形式按需挂载，既保持主程序轻盈，又让社区和 AI 都能轻松扩展新工具。

---

## 二、V2.1.0 核心特色全景

### 1. 四时段学习大厅 & 42 格学习时光机日历
- **四时段宽幅大厅**：按本机时间自动切换晨光 / 午后 / 暮色 / 深夜 4 幅书桌插画，内置 **56 句**温暖反内耗双行短句轮播；无活跃专注时智能提供「一键续学」与「先热身 15 分钟」。
- **42 格交互月历**：内置离线农历、节气与法定节假日/调休标记；每日显示专注进度环、目标截止日色条与认知卡微标，点击任意历史日期即可打开「学习时光机」抽屉回看当日全部专注与心得。

### 2. 全屏沉浸专注工作台 & Agent Skill 2.0 完整技能包引擎
- **权威防漂移计时**：由本地后端时间戳反算真实专注时长，切屏或最小化零漂移；到点播放柔和 Web Audio 风铃并自动转入心流正计时；收工支持 10 秒离线小结、AI 费曼拷打验收与认知卡沉淀。
- **Agent Skill 2.0 完整技能包（「专 Skill 专办」）**：原生兼容主流 Agent 技能仓库规范（`SKILL.md` 完整主纲 + `references/*.md` 分科知识库 + `commands/*.md` `/` 斜杠工作模式），支持 **GitHub 仓库链接免配置导入（优先 Trees API 零图片按需拉取，限流时自动无缝降级整包归档）、本地 `.zip/.md/.txt/.json` 上传与 AI 现场定制**，支持多 Skill 仓库勾选批量安装与只读内置文件浏览器。
- **双轨渐进式翻书 + `/` 斜杠命令**：对话时只预加载命中的 1～2 份参考库，同时赋予大模型 `read_skill_reference` 原生工具调用能力自主按需查阅其余文档，不把整库硬塞进上下文导致 Token 爆炸；主伴学区与 380px 贴边条均支持 `/` 实时联想补全，回复顶部透明展示启用模式与已翻阅参考，全程纯文本沙箱（绝不执行外部脚本）。

### 3. 本地学习舱（视频 / PDF / 网页三合一）+ 选装 230MB 离线听课引擎
- **零拷贝原生阅读与播放**：支持拖入本地视频（HTTP 206 流式拖动、同目录 `.srt/.vtt` 字幕自动探测挂载）与离线 `pdfjs-dist` PDF 阅读器，并支持视频右侧挂载「配套 PDF 讲义」拖拽分屏调宽。
- **低 Token 多模态视觉助教**：支持当前帧抓取、鼠标框选局部高清放大、2×2 高清板书终态选帧、全篇视频/PDF 区间总结（本地缓存防重复扣费），支持 **DeepSeek 五档思考强度**（`智能 / 关闭 / 轻度 / 深度 / 极致`），使用纯文本模型时自动优雅降级。
- **选装 230MB 本地离线语音听写引擎**：不捆绑进源码仓库，需要时在学习舱内一键流式下载阿里 `SenseVoice-Small int8 ONNX + Silero VAD`（约 230 MB），完全离线 **0 Token** 将本地网课转为 `.srt` 字幕，并一键提炼四段学霸复盘讲义与 3 道自测题；设置页随时可一键卸载释放空间。

### 4. 「学习版 Via」净化窗 + 380px 置顶贴边伴学条 + 全桌面外部软件联动
- **WebView2 持久化净化学习窗**：内置 7 套常见学习网站去噪 CSS 预设并支持自定义域名规则，保持独立持久化登录态，屏蔽推荐流与侧边广告干扰。
- **380px 置顶贴边伴学条**：一键将主窗口收拢为 380px 无边框贴边窄条，集成迷你专注条、速记笔记、`Ctrl+V` 剪贴板截图压缩直问 AI。
- **全电脑通用外部软件联动 + 0 Token 实时听课**：自动扫描电脑上正在运行的任意外部网课软件，一键左右无感并排、一键抓左窗板书（内置 DRM 纯黑防截屏拦截）；按需安装 98 KB `PyAudioWPatch` 即可监听系统播放声音（WASAPI Loopback，不录麦克风、零音频落盘），底部 1 行实时滚动字幕，下课一键生成四段学霸复盘讲义。

### 5. 开源强沙箱 MOD 生态（SDK v1.1）+ 官方「闪卡复盘 2.0」
- 内置官方示例 MOD **「闪卡复盘 v2.0.2」**：游戏卡牌桌台式复习体验——左侧多卡组二级分组架（支持 `考公 / 资料分析` 斜杠自动分组）、中间层叠实体牌堆、右侧真 3D 翻面舞台；支持问答卡 & 四选一双卡型、180 字长短内容智能分流、**0 Token 外部免费 AI 拆卡提示词一键复制与容错 JSON 导入**，以及经宿主明示确认的本机 API 一键原子拆卡。

### 6. 桌面级个性化外观 & 零门槛分场景聚光灯引导
- **两档全局字号（「标准字号 / 大字舒适」）**：纯 CSS 设计令牌驱动（零 `zoom` 畸变），全站防折行打磨，完美适配高分屏与长时间阅读。
- **软件全局背景壁纸 + 首页大厅插画 + 交互式图片裁剪弹窗**：全局背景支持一次多选收藏（上限 12 张）、显色强度与轻柔虚化 60fps 实时调节；上传前自动弹出桌面级裁剪窗口（自由拖拽、滚轮 100%～300% 缩放、竖图友好，首页插画自带左右文字/焦点构图虚线）。
- **分场景交互式新手引导**：覆盖 6 大场景，首次进入轻柔讲解，主顶栏与 380px 贴边条右上角 `?` 随时按页重播；贴边伴学内置零 Token、零落库的纯内存实景演示。

---

## 三、快速开始与安装运行

### 环境要求（源码运行）
- **操作系统**：Windows 10 / 11（64 位，内置 Edge WebView2 运行时）
- **Python**：`3.10+`（推荐 `3.11` 或 `3.12`，安装时请勾选 *Add Python to PATH*）
- **Node.js**：`18+`（仅首次构建前端静态页面需要）

### 步骤 1：克隆仓库
```powershell
git clone https://github.com/Suzuranwwww/CoveStudy.git
cd CoveStudy
```

### 步骤 2：构建前端界面（首次运行或拉取代码更新后执行一次）
```powershell
cd app/frontend
npm install
npm run build
cd ../..
```

### 步骤 3：一键启动独立桌面窗口
直接双击打开 [`app/start_app.bat`](app/start_app.bat) 即可！
- 首次启动会自动在 `app/.venv/` 创建隔离的 Python 虚拟环境并安装 [`app/requirements.txt`](app/requirements.txt) 中的依赖（不会污染你的系统 Python，若官方 PyPI 较慢会自动切换清华镜像源）。
- 启动后会自动初始化一份全新的空白本机数据库 `app/data/ai_study.db`，几秒后弹出无边框独立桌面窗口。
- 如需查看详细启动日志以便排错，请在 PowerShell 中运行：
  ```powershell
  cd app
  .\start_app.bat --console
  ```

### 步骤 4：（可选）配置大模型 API
- **完全不配置也可立即使用**大厅、日历、专注钟、目标清单、本地视频/PDF 学习舱、离线听写与闪卡 MOD 的全部离线功能。
- 若需开启 AI 增压：点击左下角 **「设置 → 大模型连接」**，选择厂商一键预设（如 DeepSeek、阿里云百炼、Gemini、OpenAI 或本地 Ollama），填入你自己的 API Key 并点击「测试连接」，待侧边栏健康灯亮起即可使用。

### 开发者前端热更新与全量自检
```powershell
# 全量四联门禁巡检（静态红线 / 302 项隔离单测 / TS 类型与构建 / 桌面壳冒烟，绝不触碰真实数据库）
& "app\.venv\Scripts\python.exe" "docs/scripts/brain_audit_tool.py" verify

# 前端开发模式（另开终端启动后端 uvicorn）
& "app\.venv\Scripts\python.exe" -m uvicorn backend.main:app --app-dir app --host 127.0.0.1 --port 8501 --reload
cd app/frontend && npm run dev
```

---

## 四、特色教学：MOD 插件使用与 5 分钟开发指南

CoveStudy 将垂直学习工具抽离为**纯 Web 强沙箱 MOD**——你不需要懂 Python、不需要改数据库，用最基础的 **HTML + CSS + JavaScript**（甚至直接让任意 AI 助手照着文档生成）就能打造与软件三套皮肤、双档字号浑然一体的专属扩展！

> 完整接口规范与全部代码范例请参阅专项开发手册：[`docs/MOD_SDK_GUIDE.md`](docs/MOD_SDK_GUIDE.md)

### 4.1 普通用户如何安装与管理 MOD？

1. **一键体验官方示例「闪卡复盘」**：
   - 打开左下角 **设置 → 扩展 MOD**；
   - 点击 **「一键安装官方示例：闪卡复盘」**，开启右侧开关；
   - 此时主侧边栏会自动出现轻量「扩展」微分组，点击「闪卡复盘」即可进入游戏卡牌桌台背诵界面（关闭所有 MOD 后该分组自动隐身，界面零负担）。
2. **导入社区 `.zip` MOD 包**：
   - 在 **设置 → 扩展 MOD** 点击 **「导入本地 .zip 插件包」**（后端自动防 ZipSlip 路径穿越、防压缩炸弹、禁止任何 `.exe/.py/.bat/.ps1` 可执行文件）；
   - 导入后每张 MOD 卡片都会以中文徽章清晰列出它申请的所有权限（例如「独立存储」「只读目标」「AI 智能拆卡」），用户一目了然。
3. **升级与安全卸载**：
   - 已有 MOD 发现新版本时，可一键覆盖更新，**个人复习进度与独立存储完整保留**；
   - 卸载 MOD 时默认保留其独立数据文件，防止误删心血（仅在明确勾选「同时彻底清除数据」时才会删除）。

### 4.2 双层安全沙箱铁律（为什么可以放心装社区 MOD？）

- **隔离沙箱**：所有 MOD 强制运行于单令牌 `<iframe sandbox="allow-scripts">`（严禁 `allow-same-origin`、`allow-top-navigation`、`allow-popups`），无法触碰主界面 DOM、Cookie 或直连 `/api/*`。
- **断网防外泄 CSP**：后端资产接口强制下发 `Content-Security-Policy: default-src 'none'; connect-src 'none'`，任何企图偷偷上传用户数据到外网的请求都会被浏览器内核直接封杀。
- **永不暴露的禁区**：大模型 `api_key`、本机磁盘绝对路径、删改核心数据库表，**永久不对任何 MOD 开放**。
- **AI 扣费必经宿主明示确认**：即便 MOD 申请了 `ai:flashcards` 权限，每次调用前宿主都会强制弹出原生确认框，展示待拆字数、目标卡组与预计张数，**点取消则 0 Token 消耗**。

### 4.3 零基础 5 分钟手搓你的第一个 MOD

在 `app/data/plugins/` 下新建文件夹（目录名必须与 `id` 完全一致），例如 `app/data/plugins/my-countdown/`，放入以下两个文件：

#### ① `manifest.json`（清单与权限声明）
```json
{
  "id": "my-countdown",
  "name": "备考倒计时看板",
  "version": "1.0.0",
  "description": "自动读取我的学习目标截止日，展示极简倒计时并同步宿主皮肤。",
  "author": "你的名字",
  "entry": "index.html",
  "icon": "timer",
  "permissions": ["theme", "storage", "read:goals", "write:toast"],
  "min_app_version": "2.0.0"
}
```

#### ② `index.html`（零依赖单文件最小可运行示例）
```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    body {
      margin: 0; padding: 24px;
      font-family: var(--font-sans, system-ui, sans-serif);
      font-size: var(--font-size-base, 14px);
      background: var(--bg-canvas, #faf6ef);
      color: var(--text-primary, #2b241d);
    }
    .card {
      background: var(--bg-surface, #fff);
      border: 1px solid var(--border-subtle, rgba(0,0,0,0.1));
      border-radius: var(--radius-lg, 16px);
      padding: 16px 20px; margin-bottom: 12px;
      display: flex; justify-content: space-between; align-items: center;
    }
    .badge {
      background: var(--accent-soft); color: var(--accent);
      padding: 4px 12px; border-radius: 999px; font-weight: 600;
    }
  </style>
</head>
<body>
  <h2 style="margin-top:0;">我的目标倒计时</h2>
  <div id="list">正在从宿主读取学习目标…</div>

  <script>
    const pending = new Map();
    let seq = 0;

    function callHost(action, payload = {}) {
      const requestId = `req-${Date.now()}-${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        window.parent.postMessage({ channel: 'ai-study-mod', version: '1.1', requestId, action, payload }, '*');
      });
    }

    function applyTheme(vars = {}) {
      Object.entries(vars).forEach(([k, v]) => document.documentElement.style.setProperty(k, v));
    }

    window.addEventListener('message', (e) => {
      if (e.source !== window.parent) return;
      const msg = e.data;
      if (!msg || msg.channel !== 'ai-study-mod') return;
      if (msg.type === 'theme-change') { applyTheme(msg.vars); return; }
      const item = pending.get(msg.requestId);
      if (item) {
        pending.delete(msg.requestId);
        msg.ok ? item.resolve(msg.data) : item.reject(new Error(msg.error || '调用失败'));
      }
    });

    (async () => {
      const init = await callHost('ready');
      applyTheme(init.vars);
      const goals = await callHost('goals.list');
      const box = document.getElementById('list');
      if (!goals.length) {
        box.textContent = '还没有设置带截止日的学习目标，快去「目标与计划」添加一个吧！';
        return;
      }
      box.innerHTML = goals.map((g) => `
        <div class="card">
          <div>
            <strong>${g.title.replace(/</g, '&lt;')}</strong>
            <div style="color:var(--text-secondary);font-size:var(--font-size-xs);margin-top:4px;">
              已完成 ${g.completed_tasks}/${g.total_tasks} 项任务 · 累计专注 ${g.total_focus_mins} 分钟
            </div>
          </div>
          <span class="badge">${g.days_left !== null ? `距目标 ${g.days_left} 天` : '长期进行中'}</span>
        </div>
      `).join('');
      await callHost('toast.show', { message: `已同步 ${goals.length} 个学习目标`, variant: 'success' });
    })();
  </script>
</body>
</html>
```

#### ③ 加载、调试与分享给他人
1. 打开 **设置 → 扩展 MOD → 重新扫描本地目录**，点开开关即可运行；修改代码后点 MOD 顶部 **「重新加载」** 立即生效。
2. 分享给社区时，将 `my-countdown/` 整个文件夹（或文件夹内全部文件）打成 `.zip` 即可一键导入。
3. **懒人秘籍**：直接把仓库里的 [`docs/MOD_SDK_GUIDE.md`](docs/MOD_SDK_GUIDE.md) 喂给你常用的 AI 编程助手，说「按这份 SDK v1.1 规范帮我写一个 XXX 沙箱 MOD」，几分钟就能得到可直接导入的插件包！

### 4.4 SDK v1.1 权限与接口速查

| 权限标识 | 说明 | 对应 `action` |
| :--- | :--- | :--- |
| `theme` | 接收三套皮肤、排版密度、两档字号与全部 CSS 变量 | `ready` / `getTheme` / 自动 `theme-change` 广播 |
| `storage` | 独立 JSON 键值存储（单 MOD 上限 **`2 MB`**） | `storage.get` / `storage.set` |
| `read:goals` | 只读当前学习目标与进度统计 | `goals.list` |
| `read:reflections` | 只读收工小结与费曼认知卡（最近 200 条） | `reflections.list` |
| `read:notes` | 只读学习舱笔记（已自动脱敏剔除本机路径） | `notes.list` |
| `write:toast` | 触发主应用顶部轻提示（≤ 120 字） | `toast.show` |
| `clipboard:write` | 通过宿主安全写入系统剪贴板（≤ 32000 字） | `clipboard.write` |
| `ai:flashcards` | 请求原子级短闪卡拆解（**必经宿主弹窗明示确认**） | `ai.generateFlashcards` |

---

## 五、个性化定制：三套护眼皮肤、全局壁纸裁剪与外挂 CSS

- **三套设计师预设主题**：`晨光手账（warm-paper）` / `极简白昼（minimal-crisp）` / `静谧深空（quiet-dark）` + 自定义主强调色 + 舒展/紧凑密度 + 标准/大字舒适双字号。
- **全局背景壁纸 & 首页大厅插画**：支持多图上传收藏、实时调节壁纸显色强度与虚化程度，并内置交互式图片裁剪窗口解决竖图构图裁切问题。
- **极客外挂皮肤（`app/data/custom.css`）**：在 `app/data/` 目录下创建 `custom.css` 即可覆写任意 CSS 设计令牌变量，无需重编前端，在设置页点击「刷新外挂样式」即可热生效：
  ```css
  /* 示例：app/data/custom.css —— 调整全局圆角与默认纸感底色 */
  :root[data-theme='warm-paper'] {
    --bg-canvas: #f6f1e7;
    --accent: #2f6f4e;
    --radius-lg: 20px;
  }
  ```

---

## 六、技术架构与项目结构

```mermaid
flowchart TB
    subgraph Shell["桌面原生壳 (PyWebView / Win32)"]
        BAT["app/start_app.bat (GBK+CRLF)"] --> LAUNCH["desktop_launcher.py<br/>无边框缩放 / 380px 贴边 / 净化窗 / 外部并排抓窗"]
    end

    subgraph Frontend["现代静态前端 (React 19 + Vite + TypeScript + Tailwind CSS)"]
        TOKENS["设计令牌皮肤引擎<br/>3 皮肤 / 2 档字号 / 全局壁纸裁剪 / custom.css"]
        PAGES["核心 4 入口: 首页大厅与日历 | 目标与计划 | AI 伴学 | 学习舱"]
        DOCK["380px 贴边伴学条 & 聚光灯新手引导"]
        MODHOST["强沙箱 MOD 宿主 (iframe allow-scripts + postMessage SDK v1.1)"]
    end

    subgraph Backend["本地 Python 后端 (FastAPI + Uvicorn + Pydantic)"]
        API["REST API + HTTP 206 流媒体 + CSP 沙箱静态托管"]
        AI["低 Token AI 路由 (五档思考强度 + 专 Skill 注入 + 原子拆卡)"]
        ASR["选装本地离线听写 (SenseVoice-Small + Silero VAD + WASAPI)"]
        CORE["SQLite WAL 引擎 + 离线农历/法定节假日"]
    end

    subgraph LocalData["本机用户数据主权区 (app/data/ · 严禁上传 Git)"]
        DB[("ai_study.db")]
        USERDATA["uploads/ · skills/ · webview/ · models/ · plugins/ · custom.css"]
    end

    LAUNCH -->|本地回环 127.0.0.1| API
    Frontend <-->|强契约 JSON| API
    API --> AI & ASR & CORE
    CORE --> DB
```

```text
CoveStudy/
├── LICENSE                                 # Apache-2.0 开源许可协议
├── README.md                               # 项目全景文档与 MOD 实战教学
├── .gitignore                              # 严密隔离本机环境与全部个人隐私数据
├── app/                                    # 应用主体工程
│   ├── config/app_brand.json               # 品牌与版本号唯一真源
│   ├── assets/img/                         # 四时段大厅内置宽幅插画
│   ├── backend/                            # FastAPI + SQLite WAL + 农历节假日 + AI/ASR/Skill2.0/MOD 服务与 302 项单测
│   ├── frontend/                           # React 19 + Vite + TypeScript + Tailwind 前端源码
│   ├── plugins_bundled/official-flashcards # 内置官方示例 MOD「闪卡复盘 v2.0.2」
│   ├── data/holidays/                      # 离线中国法定节假日公共数据（其余用户运行数据均被 .gitignore 隔离）
│   ├── desktop_launcher.py                 # PyWebView / Win32 无边框贴边与净化学习窗桌面壳
│   ├── requirements.txt                    # Python 核心依赖清单
│   └── start_app.bat                       # Windows 一键启动入口（GBK/CP936 + CRLF）
└── docs/                                   # 架构规划、强契约、MOD SDK 手册与自动化巡检工具
    ├── MASTER_PLAN.md                      # 总体架构与三期演进路线
    ├── MOD_SDK_GUIDE.md                    # 开源 MOD 开发规范与 SDK v1.1 完整文档
    ├── contracts/                          # 前后端与 MOD SDK 接口强契约
    ├── reviews/AGENT_CHANGE_REGISTRY.md    # 版本演进与里程碑验收记录
    └── scripts/brain_audit_tool.py         # 四联门禁巡检与基线工具
```

---

## 七、隐私安全、合规边界与免责声明

1. **隐私与本地数据主权**：
   - 本仓库通过 [`.gitignore`](.gitignore) 彻底隔离了 `app/data/*.db`、`app/data/uploads/`、`app/data/skills/`、`app/data/webview/`、`app/data/plugins/`、`app/data/models/` 等全部个人数据目录，不会上传任何用户的学习数据、壁纸、已装第三方 Skill、登录态或 API Key。
   - 当你在本地运行时，CoveStudy 不会向作者或任何第三方遥测服务器发送数据；唯一的外网请求仅在你主动配置大模型 API、拉取公开 Skill 链接或点击下载开源离线语音模型时发生。
2. **外部网课联动与实时听写合规声明**：
   - 「净化学习窗」「外部窗口并排与抓图」「WASAPI 系统声本地实时听写」均**仅供用户个人离线辅助学习与整理课堂笔记使用**。
   - 软件设计严格尊重内容版权：不破解任何视频加密流、不绕过付费或登录鉴权、抓图内置 DRM 纯黑防截屏拦截、实时听写**零音频/零视频文件落盘**且全程仅在本机内存与离线模型中处理。请勿将本工具用于课程盗录、传播或任何侵犯第三方知识产权的商业用途，因违规使用产生的法律责任由使用者自行承担。
3. **第三方 MOD 与按需下载组件说明**：
   - 第三方社区 MOD 由各自作者独立维护，虽然宿主实施了严格的浏览器沙箱与权限审批隔离，但导入前仍建议检查其来源与权限清单。
   - 可选离线语音引擎组件（`SenseVoice-Small` / `Silero VAD` / `sherpa-onnx` / `PyAudioWPatch` / `PyAV`）由用户在需要时按需从开源社区独立下载，遵循其各自原项目的开源许可协议。

---

## 八、开源协议与致谢

本项目基于 **[Apache License 2.0](LICENSE)** 协议开源。欢迎提 Issue、提交 PR 或分享你开发的创意学习 MOD！

感谢 [FastAPI](https://fastapi.tiangolo.com/)、[React](https://react.dev/)、[Tailwind CSS](https://tailwindcss.com/)、[Lucide](https://lucide.dev/)、[pywebview](https://pywebview.flowrl.com/)、[PDF.js](https://mozilla.github.io/pdf.js/)、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 与 [FunASR / SenseVoice](https://github.com/FunAudioLLM/SenseVoice) 等优秀开源项目为现代本地桌面应用提供坚实基石。
