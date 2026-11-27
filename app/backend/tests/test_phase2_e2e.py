"""T2.5b · Phase 2 跨模块端到端全链路隔离集成测试（V1.5 终章质检）。

本文件只验证「真实业务闭环」，不重复各模块已有的边界单测：
1. 离线优先（宪章第 1 条）：未配置模型时 5 个 `/api/ai/*` 端点统一返回 400 中文提示、
   零调用日志、健康灯保持 `off`，而目标 / 任务 / 专注 / 小结 / 日历 / 导出 100% 可用；
2. 完整自学者日常闭环：建目标 → AI 30 秒拆计划（只读不写库）→ 勾删后批量原子落盘 →
   首页里程碑 / 今日限流队列 / 一键续学 → 专注后端反算与重复结束幂等 → 任务完成 →
   收工 10 秒小结 → 费曼出题与评估自动回写 → 日历月视图 + 学习时光机单日抽屉 →
   伴学答疑注入刚沉淀的认知卡 → 周报复盘真实聚合 → 健康灯与本地数据导出。

红线遵守：
* `T-05`：全程使用 `conftest.py` 注入的 `AI_STUDY_DB_PATH` 临时库，真实 `app/data/ai_study.db` 零触碰；
* `T-06`：专注时长由后端依据起止本地时间戳 `ceil(seconds/60)` 反算，测试内独立复算校验并验证幂等；
* `T-10`：仅替换 `backend.services.ai_service.OpenAI`，全程零真实外网请求，且强制 `timeout=30.0`、`max_retries=0`。
"""

from __future__ import annotations

import json
import math
import re
from datetime import date, datetime, timedelta
from types import SimpleNamespace
from typing import Any

from backend.core import brand, db_manager
from backend.services import ai_service

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
DATETIME_FMT = "%Y-%m-%d %H:%M:%S"

GOAL_TITLE = "Pandas 数据分析实战"
GOAL_STAGE = "第 1 阶段 · 基础语法"
GOAL_COLOR = "#2f7d68"
MODEL_NAME = "deepseek-chat"
MODEL_LABEL = "E2E 测试模型"
PLAIN_API_KEY = "sk-mock-e2e-secret-key"

KNOWLEDGE_CARD = (
    "groupby 是「先分组再聚合」的流水线，适合逐列计算；"
    "pivot_table 本质是二维交叉表，遇重复键默认用 mean；"
    "财务求和与计数务必显式声明 aggfunc，多层索引先 reset_index 再筛选更不易混。"
)
FEEDBACK_LIST = [
    "默认 mean 答对了，但没说清为什么财务场景必须改 aggfunc。",
    "补上了计数去重与求和的差异，边界条件基本站稳。",
]

DROPPED_TASK_TITLE = "读一遍 pivot_table 官方示例"

# AI 拆计划 Mock 返回（5 条，其中 1 条由用户勾删）
PLAN_TASKS = [
    {"title": "跑通 Pandas 读取 CSV 与基础探查", "stage_label": "第 1 周 · 起步", "est_mins": 25, "day_offset": 0},
    {"title": "练透 loc / iloc 与布尔筛选", "stage_label": "第 1 周 · 起步", "est_mins": 30, "day_offset": 0},
    {"title": "完成 groupby 分组聚合 10 题", "stage_label": "第 1 周 · 基础", "est_mins": 20, "day_offset": 1},
    {"title": DROPPED_TASK_TITLE, "stage_label": "第 1 周 · 基础", "est_mins": 40, "day_offset": 1},
    {"title": "做一份月度销售透视小报表", "stage_label": "第 2 周 · 实战", "est_mins": 60, "day_offset": 3},
]

PROBE_QUESTIONS = [
    "同一天同一分类有多条记录时，pivot_table 默认怎么聚合？",
    "哪些场景必须显式指定 aggfunc？",
]


# --------------------------------------------------------------------------------------
# 一、Mock 与夹具工具（全过程零联网）
# --------------------------------------------------------------------------------------

def _fake_completion(
    content: str,
    *,
    prompt_tokens: int = 120,
    completion_tokens: int = 60,
) -> SimpleNamespace:
    """构造与 OpenAI SDK 结构一致的补全响应对象。"""
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
    )


def _install_mock_openai(monkeypatch, responder) -> list[dict[str, Any]]:
    """替换 `ai_service.OpenAI`，记录每次客户端初始化与请求参数，确保绝不联网。"""
    recorded: list[dict[str, Any]] = []

    class _FakeCompletions:
        def __init__(self, init_kwargs: dict[str, Any]) -> None:
            self._init_kwargs = init_kwargs

        def create(self, **kwargs: Any) -> Any:
            call_info = {"init": dict(self._init_kwargs), "create": dict(kwargs)}
            recorded.append(call_info)
            return responder(call_info)

    class _FakeOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.chat = SimpleNamespace(completions=_FakeCompletions(kwargs))

    monkeypatch.setattr(ai_service, "OpenAI", _FakeOpenAI)
    return recorded


def _feature_of(call_info: dict[str, Any]) -> str:
    """按 system 提示词特征识别本次调用属于哪个 AI 端点。"""
    system = call_info["create"]["messages"][0]["content"]
    if "规划教练" in system:
        return "plan_breakdown"
    if "复盘顾问" in system:
        return "weekly_review"
    if "费曼验收导师" in system:
        return "feynman_evaluate"
    if "费曼导师" in system:
        return "feynman_probe"
    if "个人学习伴侣" in system:
        return "chat"
    return "unknown"


def _responder(call_info: dict[str, Any]) -> Any:
    """按端点返回不同 Mock 内容，模拟真实模型的稳定输出。"""
    feature = _feature_of(call_info)
    if feature == "plan_breakdown":
        payload = {"stage_summary": "两周从零跑通数据清洗与月度透视报表", "tasks": PLAN_TASKS}
        return _fake_completion(_json(payload), prompt_tokens=180, completion_tokens=200)
    if feature == "feynman_probe":
        payload = {
            "diagnosis": "你已经抓住了分组与透视的分工，但默认聚合行为还需要确认。",
            "questions": PROBE_QUESTIONS,
        }
        return _fake_completion(_json(payload), prompt_tokens=90, completion_tokens=70)
    if feature == "feynman_evaluate":
        payload = {
            "mastery_level": 2,
            "feedback_list": FEEDBACK_LIST,
            "knowledge_card": KNOWLEDGE_CARD,
            "gap_tip": "下次试着用一个真实销售表复述多层索引的筛选顺序。",
        }
        return _fake_completion(_json(payload), prompt_tokens=160, completion_tokens=140)
    if feature == "chat":
        return _fake_completion(
            "先把二维表想成一张交叉的座位表：行是一个维度，列是另一个维度。",
            prompt_tokens=210,
            completion_tokens=48,
        )
    if feature == "weekly_review":
        payload = {
            "highlights": ["完成 1 条核心实践任务并沉淀 1 张认知卡", "专注节奏稳定"],
            "bottlenecks": ["多层索引仍是易混点，需要再做 1 次小练习"],
            "next_week_tips": ["明天先做 1 段 25 分钟透视练习", "收工后口头复述这张认知卡"],
        }
        return _fake_completion(_json(payload), prompt_tokens=260, completion_tokens=110)
    raise AssertionError(f"出现未预期的模型调用：{feature}")


def _json(payload: dict[str, Any]) -> str:
    """把 Mock 结构化输出序列化为 JSON（含代码块包裹，验证契约容错提取）。"""
    return "```json\n" + json.dumps(payload, ensure_ascii=False) + "\n```"


def _configure_cloud_profile(client) -> None:
    """在隔离库中配置并启用一个云端 OpenAI 兼容模型（密钥全程只存库内）。"""
    resp = client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "e2e-profile",
                "profiles": [
                    {
                        "id": "e2e-profile",
                        "name": MODEL_LABEL,
                        "provider": "deepseek",
                        "base_url": "https://api.example.com/v1",
                        "model": MODEL_NAME,
                        "api_key": PLAIN_API_KEY,
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200, resp.text
    profile = resp.json()["llm"]["profiles"][0]
    assert profile["has_api_key"] is True
    assert "api_key" not in profile  # 读取态绝不下发明文密钥
    assert PLAIN_API_KEY not in resp.text


def _shift(days: int) -> str:
    """返回相对今天偏移 `days` 天的 `YYYY-MM-DD`。"""
    return (date.today() + timedelta(days=days)).isoformat()


def _rewind_session_start(session_id: int, minutes: int) -> str:
    """把刚开启的专注会话起始时间回拨，模拟真实流逝（不越过今日零点）。"""
    now = datetime.now()
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    start_dt = max(day_start, now - timedelta(minutes=minutes))
    start_str = start_dt.strftime(DATETIME_FMT)
    with db_manager.get_connection(write=True) as conn:
        conn.execute("UPDATE focus_sessions SET started_at = ? WHERE id = ?", (start_str, session_id))
    return start_str


def _expected_actual_mins(started_at: str, ended_at: str) -> int:
    """测试侧独立复算后端权威时长：ceil((ended - started) / 60)。"""
    started = datetime.strptime(started_at, DATETIME_FMT)
    ended = datetime.strptime(ended_at, DATETIME_FMT)
    return int(math.ceil(max((ended - started).total_seconds(), 0.0) / 60.0))


# --------------------------------------------------------------------------------------
# 二、主链路：完整自学者日常闭环（9 步）
# --------------------------------------------------------------------------------------

def test_phase2_v15_full_learner_loop_e2e(client, isolated_db, monkeypatch):
    """V1.5 全链路闭环：离线核验 → 目标/拆解/落盘 → 首页队列 → 专注 → 认知卡 → 日历 → 周报 → 导出。"""
    recorded = _install_mock_openai(monkeypatch, _responder)
    today = date.today().isoformat()
    target_date = _shift(14)

    # 全程使用临时隔离库，真实 data/ai_study.db 零触碰（T-05）
    assert db_manager.get_db_path().resolve() == isolated_db.resolve()

    # ----------------------------------------------------------------------------------
    # 第 1 步：离线态核验 —— 未配置模型时 AI 端点统一 400，健康灯保持 off，零日志
    # ----------------------------------------------------------------------------------
    offline = client.post("/api/ai/chat", json={"message": "什么是透视表？"})
    assert offline.status_code == 400
    assert offline.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert CJK_RE.search(offline.json()["detail"])
    health_off = client.get("/api/llm/health").json()
    assert health_off["status"] == "off"
    assert health_off["configured"] is False
    assert db_manager.get_last_llm_call() is None
    assert recorded == []

    # ----------------------------------------------------------------------------------
    # 第 2 步：创建带截止日的学习目标 → 配置 Mock 模型
    # ----------------------------------------------------------------------------------
    goal_resp = client.post(
        "/api/goals",
        json={
            "title": GOAL_TITLE,
            "description": "完成 Pandas 清洗与可视化核心项目",
            "color": GOAL_COLOR,
            "target_date": target_date,
            "current_stage": GOAL_STAGE,
        },
    )
    assert goal_resp.status_code == 200, goal_resp.text
    goal = goal_resp.json()
    goal_id = goal["id"]
    assert goal["status"] == "active"
    assert goal["target_date"] == target_date
    assert goal["days_left"] == 14
    assert goal["total_tasks"] == 0
    assert goal["total_focus_mins"] == 0

    _configure_cloud_profile(client)
    health_idle = client.get("/api/llm/health").json()
    assert health_idle["status"] == "idle"
    assert health_idle["active_model"] == MODEL_NAME

    # ----------------------------------------------------------------------------------
    # 第 3 步：AI 拆计划（只读不写库）→ 用户勾删 → 批量原子落盘
    # ----------------------------------------------------------------------------------
    plan_resp = client.post(
        "/api/ai/plan-breakdown",
        json={
            "goal_title": GOAL_TITLE,
            "description": "完成 Pandas 清洗与可视化核心项目",
            "target_date": target_date,
            "daily_mins": 60,
            "current_level": "会写基础 Python",
        },
    )
    assert plan_resp.status_code == 200, plan_resp.text
    plan = plan_resp.json()
    assert len(plan["tasks"]) == len(PLAN_TASKS)
    assert plan["stage_summary"]
    assert plan["total_tokens"] > 0

    # 严格只读：拆计划不得写入任何目标/任务
    assert client.get("/api/tasks").json() == []
    assert client.get(f"/api/goals?status=all").json()[0]["total_tasks"] == 0

    # 用户勾删 1 条后，其余按 day_offset 换算本地计划日后一次性落盘
    kept_items = [
        {
            "title": item["title"],
            "stage_label": item["stage_label"],
            "planned_date": (date.today() + timedelta(days=item["day_offset"])).isoformat(),
            "est_mins": item["est_mins"],
        }
        for item in plan["tasks"]
        if item["title"] != DROPPED_TASK_TITLE
    ]
    assert len(kept_items) == 4
    batch_resp = client.post("/api/tasks/batch", json={"goal_id": goal_id, "tasks": kept_items})
    assert batch_resp.status_code == 200, batch_resp.text
    saved = batch_resp.json()
    assert [item["title"] for item in saved] == [item["title"] for item in kept_items]
    assert all(item["goal_id"] == goal_id for item in saved)
    assert all(item["goal_color"] == GOAL_COLOR for item in saved)
    assert all(item["status"] == "todo" for item in saved)
    saved_ids = [item["id"] for item in saved]
    today_task_ids = [item["id"] for item in saved if item["planned_date"] == today]

    # 补一条「昨日未完成、今天温和顺延」的独立微任务（goal_id 为 NULL）
    rolled_resp = client.post(
        "/api/tasks",
        json={
            "title": "补看昨晚没吃透的广播机制 5 分钟动画",
            "planned_date": _shift(-1),
            "est_mins": 15,
        },
    )
    assert rolled_resp.status_code == 200
    rolled_task = rolled_resp.json()
    assert rolled_task["goal_id"] is None
    assert rolled_task["rolled_over"] is True

    # 三条今日待办（2 条今日计划 + 1 条顺延），未来计划日不进今日队列
    all_tasks = client.get("/api/tasks?status=all").json()
    assert len(all_tasks) == 5
    assert len(today_task_ids) == 2

    # ----------------------------------------------------------------------------------
    # 第 4 步：首页汇总 —— 下一个里程碑 / 今日限流 3 件事（含顺延）/ 一键续学
    # ----------------------------------------------------------------------------------
    home = client.get("/api/home/summary").json()
    milestone = home["next_milestone"]
    assert milestone["id"] == goal_id
    assert milestone["title"] == GOAL_TITLE
    assert milestone["target_date"] == target_date
    assert milestone["days_left"] == 14
    assert milestone["color"] == GOAL_COLOR
    assert milestone["current_stage"] == GOAL_STAGE

    queue = home["today_tasks"]
    assert len(queue) == 3  # 零耗能「最多 3 件事」硬限流
    assert [item["id"] for item in queue] == today_task_ids + [rolled_task["id"]]
    assert [item["rolled_over"] for item in queue] == [False, False, True]  # 顺延项排在今日项之后
    assert home["resume_hint"]["task_id"] == today_task_ids[0]
    assert home["resume_hint"]["goal_id"] == goal_id
    assert home["resume_hint"]["goal_title"] == GOAL_TITLE
    assert home["resume_hint"]["est_mins"] == 25

    # 限流计数与 3 件上限在今日队列接口上同源校验
    today_queue = client.get("/api/tasks/today").json()
    assert today_queue["limit"] == 3
    assert today_queue["done_today_count"] == 0
    assert today_queue["pending_total_count"] == 5
    assert [item["id"] for item in today_queue["items"]] == [item["id"] for item in queue]

    # 限流上限同样生效（limit=2 只回 2 条）
    assert len(client.get("/api/tasks/today?limit=2").json()["items"]) == 2

    # ----------------------------------------------------------------------------------
    # 第 5 步：取 resume_hint 开启专注 → 后端反算真实时长 → 幂等 → 标记任务完成
    # ----------------------------------------------------------------------------------
    focus_task_id = home["resume_hint"]["task_id"]
    start_resp = client.post("/api/focus/start", json={"planned_mins": 25, "task_id": focus_task_id})
    assert start_resp.status_code == 200
    session_id = start_resp.json()["id"]
    assert start_resp.json()["task_id"] == focus_task_id

    assert client.get("/api/home/summary").json()["active_session"]["id"] == session_id

    start_at = _rewind_session_start(session_id, minutes=12)
    end_resp = client.post(f"/api/focus/{session_id}/end", json={"completed": True})
    assert end_resp.status_code == 200
    session = end_resp.json()
    assert session["ended_at"] is not None
    assert session["completed"] is True
    assert session["actual_mins"] >= 1
    assert session["actual_mins"] == _expected_actual_mins(session["started_at"], session["ended_at"])
    assert session["started_at"] == start_at
    actual_mins = session["actual_mins"]
    # 说明：结束接口只回会话本体，任务/目标标题由第 7 步「学习时光机」左连接完整返回

    # T-06 幂等：重复结束不得改写已结束时戳与时长
    again = client.post(f"/api/focus/{session_id}/end", json={"completed": False}).json()
    assert again["ended_at"] == session["ended_at"]
    assert again["actual_mins"] == actual_mins
    assert again["completed"] is True

    done_resp = client.put(f"/api/tasks/{focus_task_id}", json={"status": "done"})
    assert done_resp.status_code == 200
    assert done_resp.json()["status"] == "done"
    assert done_resp.json()["completed_at"] is not None

    # 完成后今日队列自动补位，顺延项正常浮出
    home_after = client.get("/api/home/summary").json()
    assert [item["id"] for item in home_after["today_tasks"]] == [today_task_ids[1], rolled_task["id"]]
    assert home_after["today_tasks"][-1]["rolled_over"] is True
    assert home_after["today_focus_mins"] == actual_mins

    queue_after = client.get("/api/tasks/today").json()
    assert queue_after["done_today_count"] == 1
    assert queue_after["pending_total_count"] == 4

    goal_after = client.get("/api/goals").json()[0]
    assert goal_after["total_tasks"] == 4
    assert goal_after["completed_tasks"] == 1
    assert goal_after["total_focus_mins"] == actual_mins

    # ----------------------------------------------------------------------------------
    # 第 6 步：收工 10 秒小结 → 费曼出题 → 费曼评估自动回写认知卡
    # ----------------------------------------------------------------------------------
    note = "今天终于分清了 groupby 和 pivot_table，但多层索引还容易混。"
    reflection_resp = client.post(
        "/api/reflections",
        json={"session_id": session_id, "task_id": focus_task_id, "date": today, "user_note": note},
    )
    assert reflection_resp.status_code == 200, reflection_resp.text
    reflection = reflection_resp.json()
    reflection_id = reflection["id"]
    assert reflection["goal_id"] == goal_id  # 仅传 task_id 时后端自动补全所在目标
    assert reflection["task_title"] == PLAN_TASKS[0]["title"]
    assert reflection["goal_title"] == GOAL_TITLE
    assert reflection["date"] == today
    assert reflection["mastery_level"] == 0
    assert reflection["knowledge_card"] == ""
    assert reflection["ai_questions"] == []

    probe_resp = client.post(
        "/api/ai/feynman/probe",
        json={"user_note": note, "reflection_id": reflection_id},
    )
    assert probe_resp.status_code == 200, probe_resp.text
    probe = probe_resp.json()
    assert probe["questions"] == PROBE_QUESTIONS
    assert probe["diagnosis"]

    qa_pairs = [
        {"question": PROBE_QUESTIONS[0], "user_answer": "默认取平均值 mean。"},
        {"question": PROBE_QUESTIONS[1], "user_answer": "财务求和、计数去重时必须显式写 aggfunc。"},
    ]
    evaluate_resp = client.post(
        "/api/ai/feynman/evaluate",
        json={"user_note": note, "qa_pairs": qa_pairs, "reflection_id": reflection_id},
    )
    assert evaluate_resp.status_code == 200, evaluate_resp.text
    evaluate = evaluate_resp.json()
    assert evaluate["mastery_level"] == 2
    assert evaluate["knowledge_card"] == KNOWLEDGE_CARD
    assert len(evaluate["feedback_list"]) == 2

    persisted = client.get(f"/api/reflections?goal_id={goal_id}").json()
    assert len(persisted) == 1
    assert persisted[0]["mastery_level"] == 2
    assert persisted[0]["knowledge_card"] == KNOWLEDGE_CARD
    assert [item["feedback"] for item in persisted[0]["ai_questions"]] == FEEDBACK_LIST
    assert [item["user_answer"] for item in persisted[0]["ai_questions"]] == [
        pair["user_answer"] for pair in qa_pairs
    ]

    # ----------------------------------------------------------------------------------
    # 第 7 步：日历月视图点亮里程碑 + 学习时光机单日抽屉
    # ----------------------------------------------------------------------------------
    month = client.get(f"/api/calendar/month?year={date.today().year}&month={date.today().month}").json()
    assert len(month["days"]) == 42
    today_cell = next(item for item in month["days"] if item["date"] == today)
    assert today_cell["is_today"] is True
    assert today_cell["reflection_count"] == 1
    assert today_cell["focus_mins"] == actual_mins
    assert today_cell["completed_sessions"] == 1
    assert today_cell["milestones"] == []  # 今天是专注日，不是目标截止日

    target_day = date.fromisoformat(target_date)
    milestone_month = client.get(
        f"/api/calendar/month?year={target_day.year}&month={target_day.month}"
    ).json()
    target_cell = next(item for item in milestone_month["days"] if item["date"] == target_date)
    assert target_cell["milestones"] == [{"id": goal_id, "title": GOAL_TITLE, "color": GOAL_COLOR}]

    day_detail = client.get(f"/api/calendar/day/{today}").json()
    assert day_detail["total_focus_mins"] == actual_mins
    assert day_detail["completed_sessions"] == 1
    assert len(day_detail["sessions"]) == 1
    detail_session = day_detail["sessions"][0]
    assert detail_session["task_title"] == PLAN_TASKS[0]["title"]
    assert detail_session["goal_title"] == GOAL_TITLE
    assert detail_session["actual_mins"] == actual_mins
    assert len(day_detail["reflections"]) == 1
    assert day_detail["reflections"][0]["knowledge_card"] == KNOWLEDGE_CARD
    assert day_detail["reflections"][0]["mastery_level"] == 2
    assert day_detail["milestones"] == []

    # ----------------------------------------------------------------------------------
    # 第 8 步：伴学答疑注入刚沉淀的认知卡 → 周报聚合真实专注与任务完成数
    # ----------------------------------------------------------------------------------
    chat_resp = client.post(
        "/api/ai/chat",
        json={"message": "怎么直观理解多层索引？", "goal_id": goal_id},
    )
    assert chat_resp.status_code == 200, chat_resp.text
    chat = chat_resp.json()
    assert chat["reply"]
    assert GOAL_TITLE in chat["context_used"]
    assert GOAL_STAGE in chat["context_used"]
    assert "注入最近 1 条认知卡" in chat["context_used"]
    chat_call = next(info for info in recorded if _feature_of(info) == "chat")
    chat_system = chat_call["create"]["messages"][0]["content"]
    assert KNOWLEDGE_CARD[:40] in chat_system  # 认知卡真实注入 system 提示词
    assert f"当前绑定目标：{GOAL_TITLE}" in chat_system

    review_resp = client.post("/api/ai/weekly-review", json={"days": 7})
    assert review_resp.status_code == 200, review_resp.text
    review = review_resp.json()
    assert "最近 7 天" in review["period_label"]
    stats = review["stats_summary"]
    assert stats["total_focus_mins"] == actual_mins
    assert stats["completed_sessions"] == 1
    assert stats["total_sessions"] == 1
    assert stats["active_days"] == 1
    assert stats["completed_tasks"] == 1
    assert stats["reflections_count"] == 1
    assert stats["active_goals_count"] == 1
    assert stats["goals_progress"][0]["id"] == goal_id
    assert stats["goals_progress"][0]["completed_tasks"] == 1
    assert stats["goals_progress"][0]["total_tasks"] == 4
    assert stats["goals_progress"][0]["total_focus_mins"] == actual_mins
    assert review["highlights"] and review["next_week_tips"]

    # ----------------------------------------------------------------------------------
    # 第 9 步：健康灯 on + 模型/延迟准确 → 数据导出含全部新表且零明文密钥
    # ----------------------------------------------------------------------------------
    health_on = client.get("/api/llm/health").json()
    assert health_on["status"] == "on"
    assert health_on["configured"] is True
    assert health_on["last_ok"] is True
    assert health_on["last_model"] == MODEL_NAME
    assert health_on["active_model"] == MODEL_NAME
    assert health_on["active_profile_name"] == MODEL_LABEL
    assert isinstance(health_on["last_latency_ms"], int) and health_on["last_latency_ms"] >= 0
    assert health_on["last_error_code"] == ""
    assert health_on["last_ts"]

    # 五次 AI 调用全部落库且模型名一致（T-10 心跳日志）
    with db_manager.get_connection() as conn:
        log_rows = conn.execute(
            "SELECT feature, model, ok, total_tokens FROM llm_call_log ORDER BY id ASC"
        ).fetchall()
    assert [row["feature"] for row in log_rows] == [
        "plan_breakdown",
        "feynman_probe",
        "feynman_evaluate",
        "chat",
        "weekly_review",
    ]
    assert all(row["ok"] == 1 for row in log_rows)
    assert all(row["model"] == MODEL_NAME for row in log_rows)
    assert all(row["total_tokens"] > 0 for row in log_rows)

    # 全 Mock 零联网 + 强制超时/零重试（T-10）
    assert len(recorded) == 5
    assert {_feature_of(info) for info in recorded} == {
        "plan_breakdown",
        "feynman_probe",
        "feynman_evaluate",
        "chat",
        "weekly_review",
    }
    for info in recorded:
        assert info["init"]["base_url"] == "https://api.example.com/v1"
        assert info["init"]["timeout"] == ai_service.AI_TIMEOUT_SECONDS
        assert info["init"]["max_retries"] == 0
        assert info["create"]["timeout"] == ai_service.AI_TIMEOUT_SECONDS
    assert recorded[0]["create"]["max_tokens"] == 900  # plan_breakdown 控费封顶

    export_resp = client.get("/api/data/export")
    assert export_resp.status_code == 200
    export = export_resp.json()
    assert export["app"]["version"] == brand.get_version()
    assert len(export["study_goals"]) == 1
    assert export["study_goals"][0]["id"] == goal_id
    assert len(export["goal_tasks"]) == 5
    assert sorted(item["id"] for item in export["goal_tasks"]) == sorted(saved_ids + [rolled_task["id"]])
    assert len(export["study_reflections"]) == 1
    assert export["study_reflections"][0]["knowledge_card"] == KNOWLEDGE_CARD
    assert [item["feedback"] for item in export["study_reflections"][0]["ai_questions"]] == FEEDBACK_LIST
    assert len(export["focus_sessions"]) == 1
    assert export["focus_sessions"][0]["actual_mins"] == actual_mins

    # 密钥安全：导出只保留 has_api_key 布尔标记，绝无明文/脱敏串外泄
    export_profile = export["settings"]["llm"]["profiles"][0]
    assert set(export_profile) == {"id", "name", "provider", "base_url", "model", "has_api_key"}
    assert export_profile["has_api_key"] is True
    assert PLAIN_API_KEY not in export_resp.text
    assert "api_key_masked" not in export_resp.text


# --------------------------------------------------------------------------------------
# 三、离线优先兜底：无模型时核心学习闭环仍须 100% 可用（宪章第 1 条）
# --------------------------------------------------------------------------------------

def test_phase2_v15_core_loop_works_fully_offline(client, monkeypatch):
    """完全未配置模型时：AI 全线 400 中文提示，目标/专注/小结/日历/导出闭环照常运转。"""
    recorded = _install_mock_openai(monkeypatch, _responder)
    today = date.today().isoformat()

    ai_payloads = [
        ("/api/ai/plan-breakdown", {"goal_title": "离线也能拆计划"}),
        ("/api/ai/feynman/probe", {"user_note": "今天复习了列表推导式。"}),
        (
            "/api/ai/feynman/evaluate",
            {"user_note": "今天复习了列表推导式。", "qa_pairs": [{"question": "推导式的可读性边界？", "user_answer": "嵌套两层以上就该改写。"}]},
        ),
        ("/api/ai/chat", {"message": "离线能答疑吗？"}),
        ("/api/ai/weekly-review", {"days": 7}),
    ]
    for path, payload in ai_payloads:
        resp = client.post(path, json=payload)
        assert resp.status_code == 400, (path, resp.text)
        assert resp.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL

    assert recorded == []
    assert db_manager.get_last_llm_call() is None
    assert client.get("/api/llm/health").json()["status"] == "off"

    goal = client.post("/api/goals", json={"title": "离线英语听力", "target_date": _shift(30)}).json()
    task = client.post(
        "/api/tasks",
        json={"title": "精听 1 段 3 分钟播客", "goal_id": goal["id"], "planned_date": today},
    ).json()

    session_id = client.post("/api/focus/start", json={"planned_mins": 20, "task_id": task["id"]}).json()["id"]
    _rewind_session_start(session_id, minutes=6)
    session = client.post(f"/api/focus/{session_id}/end", json={"completed": True}).json()
    assert session["actual_mins"] == _expected_actual_mins(session["started_at"], session["ended_at"])
    assert session["actual_mins"] >= 1

    client.put(f"/api/tasks/{task['id']}", json={"status": "done"})
    reflection = client.post(
        "/api/reflections",
        json={"session_id": session_id, "task_id": task["id"], "user_note": "听清了大意，细节数字还会漏。"},
    ).json()
    assert reflection["goal_id"] == goal["id"]
    assert reflection["mastery_level"] == 0

    home = client.get("/api/home/summary").json()
    assert home["today_focus_mins"] == session["actual_mins"]
    assert home["next_milestone"]["days_left"] == 30
    assert client.get("/api/tasks/today").json()["done_today_count"] == 1

    month = client.get(f"/api/calendar/month?year={date.today().year}&month={date.today().month}").json()
    today_cell = next(item for item in month["days"] if item["date"] == today)
    assert today_cell["reflection_count"] == 1
    assert today_cell["focus_mins"] == session["actual_mins"]

    day_detail = client.get(f"/api/calendar/day/{today}").json()
    assert day_detail["sessions"][0]["task_title"] == task["title"]
    assert day_detail["reflections"][0]["user_note"] == "听清了大意，细节数字还会漏。"

    export = client.get("/api/data/export").json()
    assert export["app"]["version"] == brand.get_version()
    assert len(export["study_goals"]) == 1
    assert len(export["goal_tasks"]) == 1
    assert len(export["study_reflections"]) == 1
    assert len(export["focus_sessions"]) == 1
    assert export["settings"]["llm"]["profiles"] == []
