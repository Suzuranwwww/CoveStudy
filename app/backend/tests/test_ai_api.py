"""Phase 2 低 Token AI 引擎接口自动化测试（`T2.2` · 全 Mock 零联网隔离测试）。

覆盖点：
1. 未配置模型时 5 个 `/api/ai/*` 端点统一返回 HTTP 400 契约中文提示，且不污染 `llm_call_log`；
2. 本地免密钥渠道（Ollama）配置解析与 `timeout=30.0 / max_retries=0` 强制参数校验；
3. 全部 5 个 `/api/ai/*` 端点成功链路、容错 JSON 提取（代码块 + 说明文字 + `<think>` 标签）与数值钳位；
4. `plan-breakdown` 严格只读不写库；`feynman/evaluate` 传 `reflection_id` 真实持久化回写；
5. `chat` 超过 6 条历史（单条 > 600 字）与多条超长认知卡（> 3 条、单条 > 120 字）被硬裁剪；
6. `weekly-review` Python 侧 0 Token 本地聚合与最多 10 条小结截断；
7. 超时与非法 JSON 优雅中文降级 + `llm_call_log` 写入 + `GET /api/llm/health` `idle -> on -> bad` 四态切换。
"""

from __future__ import annotations

import json
import re
from types import SimpleNamespace
from typing import Any

import httpx
import openai
import pytest

from backend.core import db_manager
from backend.services import ai_service, live_asr_service

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _assert_chinese(text: str) -> None:
    """断言提示文本包含可读中文，而非裸英文堆栈。"""
    assert _CJK_RE.search(text), f"期望中文提示，实际收到：{text!r}"


def _configure_cloud_profile(client) -> None:
    """在隔离库中配置并启用一个云端 OpenAI 兼容模型。"""
    resp = client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "deepseek-main",
                "profiles": [
                    {
                        "id": "deepseek-main",
                        "name": "测试云端模型",
                        "provider": "deepseek",
                        "base_url": "https://api.example.com/v1",
                        "model": "deepseek-chat",
                        "api_key": "sk-mock-secret-key",
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200


def _configure_ollama_profile(client) -> None:
    """在隔离库中配置免密钥本地 Ollama 模型。"""
    resp = client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "ollama-local",
                "profiles": [
                    {
                        "id": "ollama-local",
                        "name": "本地 Ollama",
                        "provider": "ollama",
                        "base_url": "http://127.0.0.1:11434/v1",
                        "model": "qwen2.5:7b",
                        "api_key": "",
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200


def _fake_completion(
    content: str,
    *,
    prompt_tokens: int = 120,
    completion_tokens: int = 60,
) -> SimpleNamespace:
    """构造与 OpenAI SDK 一致的补全响应对象（零联网）。"""
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
    )


def _install_mock_openai(
    monkeypatch,
    responder,
) -> list[dict[str, Any]]:
    """替换 `ai_service.OpenAI` 并记录每次客户端初始化与请求参数，确保绝不联网。"""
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


# --------------------------------------------------------------------------------------
# 一、未配置拦截与本地免密钥兼容
# --------------------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("path", "payload"),
    [
        ("/api/ai/plan-breakdown", {"goal_title": "入门 SQL 查询"}),
        ("/api/ai/feynman/probe", {"user_note": "今天学了 INNER JOIN 和 LEFT JOIN。"}),
        (
            "/api/ai/feynman/evaluate",
            {
                "user_note": "今天学了 JOIN。",
                "qa_pairs": [{"question": "LEFT JOIN 保留哪一侧？", "user_answer": "保留左表全部行"}],
            },
        ),
        ("/api/ai/chat", {"message": "帮我通俗解释一下索引"}),
        ("/api/ai/weekly-review", {"days": 7}),
    ],
)
def test_ai_endpoints_unconfigured_return_400_without_logging(client, monkeypatch, path, payload):
    """未配置激活模型时返回 400 契约中文提示，不发起调用，也不污染心跳日志。"""
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post(path, json=payload)
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert recorded == []
    assert db_manager.get_last_llm_call() is None
    assert client.get("/api/llm/health").json()["status"] == "off"


def test_ollama_keyless_profile_and_timeout_enforcement(client, monkeypatch):
    """免密钥 Ollama 配置可正常调用，并强制携带 timeout=30.0 与 max_retries=0。"""
    _configure_ollama_profile(client)
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("你好，本地模型已就绪。", prompt_tokens=30, completion_tokens=15),
    )

    resp = client.post("/api/ai/chat", json={"message": "什么是递归？"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["reply"] == "你好，本地模型已就绪。"
    assert body["total_tokens"] == 45
    assert body["context_used"] == "通用伴学模式 · 未绑定特定目标"

    assert len(recorded) == 1
    init_args = recorded[0]["init"]
    assert init_args["api_key"] == "local-no-key"
    assert init_args["base_url"] == "http://127.0.0.1:11434/v1"
    assert init_args["timeout"] == 30.0
    assert init_args["max_retries"] == 0
    assert recorded[0]["create"]["max_tokens"] == 800
    assert recorded[0]["create"]["timeout"] == 30.0


# --------------------------------------------------------------------------------------
# 二、端点 1：POST /api/ai/plan-breakdown（只读 + 代码块容错 + 数值钳位）
# --------------------------------------------------------------------------------------

def test_plan_breakdown_fenced_json_clamping_and_readonly(client, monkeypatch):
    """支持 ```json 代码块与说明文字容错、数值钳位与最多 10 条截断，且绝不自动写库。"""
    _configure_cloud_profile(client)

    raw_tasks = [
        {"title": "配置环境并跑通第一个脚本", "stage_label": "第1周·起步", "est_mins": 2, "day_offset": -5},
        {"title": "完成 10 道基础语法练习", "stage_label": "第1周·起步", "est_mins": 500, "day_offset": 120},
    ] + [
        {"title": f"实战小步 {idx}", "stage_label": "第2周·进阶", "est_mins": 30, "day_offset": idx}
        for idx in range(3, 14)
    ]
    fenced_reply = (
        "<think>先帮自学者拆解为小步可执行任务</think>\n"
        "下面是为你拆解的学习清单：\n"
        "```json\n"
        + json.dumps({"stage_summary": "分两周从零跑通基础并落地小项目", "tasks": raw_tasks}, ensure_ascii=False)
        + "\n```\n祝你学习顺利！"
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(fenced_reply, prompt_tokens=180, completion_tokens=220),
    )

    resp = client.post(
        "/api/ai/plan-breakdown",
        json={
            "goal_title": "Python 自动化办公入门",
            "description": "用脚本批量整理表格与重命名文件",
            "target_date": "2027-01-15",
            "daily_mins": 45,
            "current_level": "零基础",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["stage_summary"] == "分两周从零跑通基础并落地小项目"
    assert len(body["tasks"]) == 10
    assert body["tasks"][0]["est_mins"] == 5
    assert body["tasks"][0]["day_offset"] == 0
    assert body["tasks"][1]["est_mins"] == 240
    assert body["tasks"][1]["day_offset"] == 90
    assert body["total_tokens"] == 400
    assert body["latency_ms"] >= 0
    assert recorded[0]["create"]["max_tokens"] == 900

    # 严格只读不写库验证
    assert client.get("/api/tasks").json() == []
    assert client.get("/api/goals?status=all").json() == []

    # 验证心跳日志与持久化 Token 记录
    log = db_manager.get_last_llm_call()
    assert log is not None
    assert log["feature"] == "plan_breakdown"
    assert log["ok"] is True
    with db_manager.get_connection() as conn:
        token_row = conn.execute(
            "SELECT prompt_tokens, completion_tokens, total_tokens FROM llm_call_log WHERE id = ?",
            (log["id"],),
        ).fetchone()
    assert token_row is not None
    assert token_row["prompt_tokens"] == 180
    assert token_row["completion_tokens"] == 220
    assert token_row["total_tokens"] == 400


def test_plan_breakdown_invalid_target_date_returns_422_without_calling_llm(client, monkeypatch):
    """非法截止日期在调用模型前直接拦截，返回中文 422 且零 Token 浪费。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post(
        "/api/ai/plan-breakdown",
        json={"goal_title": "英语听力进阶", "target_date": "2026/13/99"},
    )
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])
    assert recorded == []


# --------------------------------------------------------------------------------------
# 三、端点 2 & 3：费曼拷打出题 + 评估与自动回写
# --------------------------------------------------------------------------------------

def test_feynman_probe_trims_to_two_questions_and_injects_light_context(client, monkeypatch):
    """费曼出题严格裁剪至最多 2 题，并仅注入 1 行目标/任务精简上下文。"""
    _configure_cloud_profile(client)
    goal = client.post(
        "/api/goals",
        json={"title": "Pandas 数据清洗", "current_stage": "第1阶段·透视表"},
    ).json()
    task = client.post(
        "/api/tasks",
        json={"title": "练习 pivot_table 聚合", "goal_id": goal["id"]},
    ).json()

    probe_json = json.dumps(
        {
            "diagnosis": "你已经分清了基础用法，但聚合冲突时的默认行为还值得确认。",
            "questions": [
                "如果同一天同一分类有多条记录，pivot_table 默认怎么聚合？",
                "什么时候该用 groupby 而不是 pivot_table？",
                "这道多余的第三题应被自动裁掉。",
            ],
        },
        ensure_ascii=False,
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(f"好的，请看：\n{probe_json}", prompt_tokens=90, completion_tokens=70),
    )

    resp = client.post(
        "/api/ai/feynman/probe",
        json={
            "user_note": "今天学会了 groupby 和 pivot_table，能把明细表汇总成交叉表。",
            "goal_id": goal["id"],
            "task_id": task["id"],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["questions"]) == 2
    assert "多余的第三题" not in "".join(body["questions"])
    assert body["total_tokens"] == 160

    create_args = recorded[0]["create"]
    assert create_args["max_tokens"] == 400
    user_prompt = create_args["messages"][1]["content"]
    assert "Pandas 数据清洗" in user_prompt
    assert "练习 pivot_table 聚合" in user_prompt


def test_feynman_probe_rejects_blank_note(client, monkeypatch):
    """空白 user_note 在参数校验阶段被拦截，防止白白消耗 Token。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post("/api/ai/feynman/probe", json={"user_note": "   "})
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])
    assert recorded == []


def test_feynman_evaluate_persists_back_to_reflection(client, monkeypatch):
    """传入 reflection_id 时自动回写 mastery_level、knowledge_card 与完整 ai_questions。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "HTTP 协议基础"}).json()
    reflection = client.post(
        "/api/reflections",
        json={
            "goal_id": goal["id"],
            "user_note": "弄明白了 GET 和 POST 的常见语义区别。",
        },
    ).json()

    # 故意返回越界 mastery_level=9 与少于题数的 feedback_list，验证自动钳位与补齐
    eval_payload = {
        "mastery_level": 9,
        "feedback_list": ["准确抓住了幂等性的核心区别。"],
        "knowledge_card": (
            "1. GET 语义上用于安全读取，应保持幂等且参数通常在 URL 中。\n"
            "2. POST 用于提交或改变服务端状态，多次重复提交可能产生副作用。\n"
            "3. 幂等性指同一请求执行一次与多次对资源最终状态一致。"
        ),
        "gap_tip": "后续可再对比 PUT 与 PATCH 在局部更新上的区别。",
    }
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            f"```json\n{json.dumps(eval_payload, ensure_ascii=False)}\n```",
            prompt_tokens=150,
            completion_tokens=130,
        ),
    )

    qa_pairs = [
        {"question": "为什么支付提交不能用 GET？", "user_answer": "GET 可被缓存或重试，且不适合修改状态。"},
        {"question": "什么是幂等性？", "user_answer": "重复执行多次结果状态一样。"},
    ]
    resp = client.post(
        "/api/ai/feynman/evaluate",
        json={
            "user_note": "弄明白了 GET 和 POST 的常见语义区别。",
            "qa_pairs": qa_pairs,
            "reflection_id": reflection["id"],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["mastery_level"] == 3
    assert len(body["feedback_list"]) == 2
    assert "GET 语义上用于安全读取" in body["knowledge_card"]
    assert body["total_tokens"] == 280
    assert recorded[0]["create"]["max_tokens"] == 600

    # 通过 GET /api/reflections 验证真实持久化回写
    listed = client.get("/api/reflections").json()
    assert len(listed) == 1
    persisted = listed[0]
    assert persisted["id"] == reflection["id"]
    assert persisted["mastery_level"] == 3
    assert persisted["knowledge_card"] == body["knowledge_card"]
    assert len(persisted["ai_questions"]) == 2
    assert persisted["ai_questions"][0] == {
        "question": qa_pairs[0]["question"],
        "user_answer": qa_pairs[0]["user_answer"],
        "feedback": body["feedback_list"][0],
    }
    assert persisted["ai_questions"][1]["feedback"] == body["feedback_list"][1]


def test_feynman_evaluate_missing_reflection_returns_404_before_llm(client, monkeypatch):
    """传入不存在的 reflection_id 时先返回 404 中文提示，不消耗任何模型 Token。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post(
        "/api/ai/feynman/evaluate",
        json={
            "user_note": "今天复习了闭包。",
            "qa_pairs": [{"question": "闭包捕获的是值还是引用？", "user_answer": "变量绑定"}],
            "reflection_id": 999999,
        },
    )
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])
    assert recorded == []


# --------------------------------------------------------------------------------------
# 四、端点 4：POST /api/ai/chat（历史与认知卡硬性低 Token 裁剪）
# --------------------------------------------------------------------------------------

def test_chat_strictly_crops_history_and_goal_knowledge_cards(client, monkeypatch):
    """超过 6 条历史（且单条超 600 字）与超过 3 条认知卡（且单条超 120 字）均严格裁剪。"""
    _configure_cloud_profile(client)
    goal = client.post(
        "/api/goals",
        json={"title": "线性代数直觉", "current_stage": "第2阶段·矩阵变换"},
    ).json()

    # 依次写入 5 条认知卡，每条超 180 字；按 created_at/id 倒序应仅注入最新的第 3/4/5 条
    for idx in range(1, 6):
        client.post(
            "/api/reflections",
            json={
                "goal_id": goal["id"],
                "user_note": f"第{idx}次笔记",
                "knowledge_card": f"卡片{idx}：" + ("矩阵是线性空间的变换规则" * 18) + f"【尾标{idx}】",
                "mastery_level": 2,
            },
        )

    # 构造 10 条历史（每条 > 800 字），应仅保留最后 6 条（H4..H9）且每条 <= 600 字
    long_history = [
        {
            "role": "user" if i % 2 == 0 else "assistant",
            "content": f"历史{i}:" + ("甲" * 800) + f"尾{i}",
        }
        for i in range(10)
    ]

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("可以把特征向量想象成变换后方向不变的轴线。", prompt_tokens=210, completion_tokens=40),
    )

    resp = client.post(
        "/api/ai/chat",
        json={
            "message": "特征向量怎么直观理解？",
            "goal_id": goal["id"],
            "history": long_history,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert "特征向量" in body["reply"]
    assert "线性代数直觉" in body["context_used"]
    assert "第2阶段·矩阵变换" in body["context_used"]
    assert "最近 3 条认知卡" in body["context_used"]
    assert body["total_tokens"] == 250

    sent_messages = recorded[0]["create"]["messages"]
    # 1 条 system + 6 条裁剪历史 + 1 条当前 user = 8 条
    assert len(sent_messages) == 8
    system_prompt = sent_messages[0]["content"]
    assert "线性代数直觉" in system_prompt
    assert "第2阶段·矩阵变换" in system_prompt

    # 最新 3 条卡片（卡片5/4/3）在 system 中，较旧的卡片1/2 被裁掉，且单条卡片尾部被 <=120 字截断
    assert "卡片5：" in system_prompt
    assert "卡片4：" in system_prompt
    assert "卡片3：" in system_prompt
    assert "卡片2：" not in system_prompt
    assert "卡片1：" not in system_prompt
    assert "【尾标5】" not in system_prompt
    card_lines = [line for line in system_prompt.splitlines() if re.match(r"^[1-3]\. ", line)]
    assert len(card_lines) == 3
    for line in card_lines:
        card_body = line.split(". ", 1)[1]
        assert len(card_body) <= 120

    # 校验历史仅保留 H4..H9，且每条 <= 600 字
    history_sent = sent_messages[1:7]
    assert [msg["content"][:4] for msg in history_sent] == [f"历史{i}:" for i in range(4, 10)]
    for msg in history_sent:
        assert len(msg["content"]) <= 600


def test_chat_missing_goal_returns_404_before_llm(client, monkeypatch):
    """绑定不存在的 goal_id 时返回中文 404，不调用大模型。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("ok"))

    resp = client.post("/api/ai/chat", json={"message": "你好", "goal_id": 888888})
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])
    assert recorded == []


# --------------------------------------------------------------------------------------
# 五、端点 5：POST /api/ai/weekly-review（Python 侧 0 Token 本地聚合）
# --------------------------------------------------------------------------------------

def test_weekly_review_aggregates_locally_and_caps_reflections(client, monkeypatch):
    """Python 侧准确聚合专注/任务/活跃目标进度，并将小结摘录严格限制在最多 10 条。"""
    _configure_cloud_profile(client)
    goal = client.post(
        "/api/goals",
        json={"title": "Rust 所有权实战", "current_stage": "借用检查"},
    ).json()
    task = client.post(
        "/api/tasks",
        json={"title": "写通生命周期练习", "goal_id": goal["id"]},
    ).json()
    client.put(f"/api/tasks/{task['id']}", json={"status": "done"})

    # 造一条已完成的专注记录
    session_id = client.post("/api/focus/start", json={"planned_mins": 25, "task_id": task["id"]}).json()["id"]
    with db_manager.get_connection(write=True) as conn:
        conn.execute(
            "UPDATE focus_sessions SET ended_at = started_at, actual_mins = 35, completed = 1 WHERE id = ?",
            (session_id,),
        )

    # 写入 12 条小结，验证发给模型的摘录最多 10 条
    for idx in range(1, 13):
        client.post(
            "/api/reflections",
            json={
                "goal_id": goal["id"],
                "user_note": f"本周小结标记#{idx}",
                "knowledge_card": f"认知摘录#{idx}：理解移动语义与借用规则。",
                "mastery_level": 2,
            },
        )

    review_json = json.dumps(
        {
            "highlights": ["本周保持稳定输出，完成 1 条核心实践任务", "费曼认知卡沉淀积极"],
            "bottlenecks": ["专注频次还可以从单次延长改为每日小段保底"],
            "next_week_tips": ["每天先开 1 段 25 分钟微专注", "挑 1 张掌握度 2 的认知卡口头复述"],
        },
        ensure_ascii=False,
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(review_json, prompt_tokens=260, completion_tokens=110),
    )

    resp = client.post("/api/ai/weekly-review", json={"days": 7})
    assert resp.status_code == 200
    body = resp.json()
    assert "最近 7 天" in body["period_label"]
    stats = body["stats_summary"]
    assert stats["days"] == 7
    assert stats["total_focus_mins"] == 35
    assert stats["completed_sessions"] == 1
    assert stats["active_days"] == 1
    assert stats["completed_tasks"] == 1
    assert stats["reflections_count"] == 12
    assert stats["active_goals_count"] == 1
    assert stats["goals_progress"][0]["title"] == "Rust 所有权实战"
    assert len(body["highlights"]) == 2
    assert len(body["bottlenecks"]) == 1
    assert len(body["next_week_tips"]) == 2
    assert body["total_tokens"] == 370

    # 验证发给模型的摘录最多 10 条（最新的 #12..#3 在内，最早的 #1/#2 被裁掉）
    assert recorded[0]["create"]["max_tokens"] == 700
    user_digest = recorded[0]["create"]["messages"][1]["content"]
    assert "认知摘录#12" in user_digest
    assert "认知摘录#3" in user_digest
    assert "认知摘录#2" not in user_digest
    assert "认知摘录#1：" not in user_digest


def test_weekly_review_days_bounds_returns_chinese_422(client):
    """days 超出 3~30 范围返回中文 422。"""
    for bad_days in (2, 31):
        resp = client.post("/api/ai/weekly-review", json={"days": bad_days})
        assert resp.status_code == 422
        _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 六、异常优雅降级 + 健康灯四态联动（idle -> on -> bad）
# --------------------------------------------------------------------------------------

def test_health_light_transitions_idle_to_on_to_bad_on_timeout_and_invalid_json(client, monkeypatch):
    """验证配置后健康灯为 idle，成功调用转 on，超时与非法 JSON 均降级中文并转 bad。"""
    _configure_cloud_profile(client)

    # 1. 刚配置未调用：idle
    assert client.get("/api/llm/health").json()["status"] == "idle"

    # 2. 成功调用一次：idle -> on
    _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("一步一步来就对了。", prompt_tokens=50, completion_tokens=20),
    )
    ok_resp = client.post("/api/ai/chat", json={"message": "给我一点节奏建议"})
    assert ok_resp.status_code == 200
    health_on = client.get("/api/llm/health").json()
    assert health_on["status"] == "on"
    assert health_on["last_ok"] is True

    # 3. 模拟超时：on -> bad，返回 504 中文提示并写入 timeout 日志
    def _raise_timeout(_info):
        raise openai.APITimeoutError(request=httpx.Request("POST", "https://api.example.com/v1/chat/completions"))

    _install_mock_openai(monkeypatch, _raise_timeout)
    timeout_resp = client.post("/api/ai/chat", json={"message": "会超时的请求"})
    assert timeout_resp.status_code == 504
    _assert_chinese(timeout_resp.json()["detail"])
    assert "超时" in timeout_resp.json()["detail"]

    health_timeout = client.get("/api/llm/health").json()
    assert health_timeout["status"] == "bad"
    assert health_timeout["last_ok"] is False
    assert health_timeout["last_error_code"] == "timeout"

    # 4. 模拟非法 JSON：返回 502 指定中文提示（绝不 500）并写入 invalid_json 日志
    _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("抱歉，我今天不想输出 JSON 格式。", prompt_tokens=80, completion_tokens=25),
    )
    bad_json_resp = client.post("/api/ai/feynman/probe", json={"user_note": "今天复习了队列与栈。"})
    assert bad_json_resp.status_code == 502
    assert bad_json_resp.json()["detail"] == ai_service.INVALID_JSON_DETAIL

    last_log = db_manager.get_last_llm_call()
    assert last_log is not None
    assert last_log["feature"] == "feynman_probe"
    assert last_log["ok"] is False
    assert last_log["error_code"] == "invalid_json"
    with db_manager.get_connection() as conn:
        token_row = conn.execute(
            "SELECT prompt_tokens, completion_tokens, total_tokens FROM llm_call_log WHERE id = ?",
            (last_log["id"],),
        ).fetchone()
    assert token_row is not None
    assert token_row["prompt_tokens"] == 80
    assert token_row["completion_tokens"] == 25
    assert token_row["total_tokens"] == 105

    health_bad_json = client.get("/api/llm/health").json()
    assert health_bad_json["status"] == "bad"
    assert health_bad_json["last_error_code"] == "invalid_json"


# --------------------------------------------------------------------------------------
# 七、V1.6「专 Skill 专办」全链路注入、切换零串味、1800 字截断与通道 ③（T2.7b）
# --------------------------------------------------------------------------------------

def test_chat_goal_skill_injection_and_isolation(client, monkeypatch):
    """目标 A 绑 Skill、目标 B 无 Skill、通用模式严格隔离：选 A 生效，切 B 与通用模式零串味。"""
    _configure_cloud_profile(client)
    goal_a = client.post(
        "/api/goals",
        json={"title": "2026 考公上岸", "current_stage": "资料分析速算"},
    ).json()
    goal_b = client.post(
        "/api/goals",
        json={"title": "Rust 系统编程", "current_stage": "所有权基础"},
    ).json()

    skill_1 = client.post(
        "/api/skills",
        json={
            "name": "考公行测导师",
            "description": "资料分析速算与截位直除训练",
            "instructions": "【专有口令A】先引导考生判断增长率题型，再给出截位直除速算步骤。",
            "source_type": "manual",
            "bind_goal_id": goal_a["id"],
        },
    ).json()
    skill_2 = client.post(
        "/api/skills",
        json={
            "name": "申论踩点教练",
            "description": "提炼材料踩分关键词",
            "instructions": "【专有口令B】所有申论作答必须按总分结构标出踩分关键词。",
            "source_type": "manual",
        },
    ).json()

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("收到，已按对应方法为你解答。", prompt_tokens=100, completion_tokens=30),
    )

    # 1. 目标 A（绑 1 个 Skill）：System Prompt 含专有口令 A，context_used 透明追加 Skill 标记
    resp_a1 = client.post(
        "/api/ai/chat",
        json={"message": "基期量怎么速算？", "goal_id": goal_a["id"]},
    )
    assert resp_a1.status_code == 200
    body_a1 = resp_a1.json()
    assert body_a1["context_used"].endswith(" · 已启用 Skill：考公行测导师")
    sys_a1 = recorded[0]["create"]["messages"][0]["content"]
    assert "考公行测导师" in sys_a1
    assert "【专有口令A】" in sys_a1

    # 2. 切换至目标 B（无 Skill）：严格不注入目标 A 的 Skill，且不显示 Skill 标记
    resp_b = client.post(
        "/api/ai/chat",
        json={"message": "借用检查怎么理解？", "goal_id": goal_b["id"]},
    )
    assert resp_b.status_code == 200
    body_b = resp_b.json()
    assert "已启用 Skill" not in body_b["context_used"]
    sys_b = recorded[1]["create"]["messages"][0]["content"]
    assert "考公行测导师" not in sys_b
    assert "【专有口令A】" not in sys_b

    # 3. 切换至通用伴学模式（goal_id=None）：零注入、零 Skill 标记
    resp_gen = client.post("/api/ai/chat", json={"message": "怎么安排专注节奏？"})
    assert resp_gen.status_code == 200
    body_gen = resp_gen.json()
    assert body_gen["context_used"] == ai_service.UNBOUND_CHAT_CONTEXT
    sys_gen = recorded[2]["create"]["messages"][0]["content"]
    assert "考公行测导师" not in sys_gen
    assert "【专有口令A】" not in sys_gen

    # 4. 目标 A 再绑定第 2 个 Skill：按绑定顺序双双注入，context_used 以顿号拼接
    bind_resp = client.post(f"/api/goals/{goal_a['id']}/skills/{skill_2['id']}")
    assert bind_resp.status_code == 200
    resp_a2 = client.post(
        "/api/ai/chat",
        json={"message": "帮我统筹行测与申论复盘", "goal_id": goal_a["id"]},
    )
    assert resp_a2.status_code == 200
    assert resp_a2.json()["context_used"].endswith(" · 已启用 Skill：考公行测导师、申论踩点教练")
    sys_a2 = recorded[3]["create"]["messages"][0]["content"]
    assert "【专有口令A】" in sys_a2
    assert "【专有口令B】" in sys_a2
    assert skill_1["id"] != skill_2["id"]


def test_goal_skill_instructions_hard_truncated_to_1800_chars(client, monkeypatch):
    """单条 Skill 正文超过 1800 字时，注入给模型的指令被硬截断至 <= 1800 字且丢失超长尾部。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "超长指令控费测试目标"}).json()

    long_instructions = "起" + ("甲" * 1790) + "【1800内】" + ("乙" * 1200) + "【超限尾部哨兵】"
    assert len(long_instructions) > 2500

    created = client.post(
        "/api/skills",
        json={
            "name": "超长专家技能",
            "description": "验证 1800 字硬截断",
            "instructions": long_instructions,
            "bind_goal_id": goal["id"],
        },
    ).json()
    assert created["needs_condense"] is True

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("ok", prompt_tokens=110, completion_tokens=20),
    )

    resp = client.post("/api/ai/chat", json={"message": "测试截断", "goal_id": goal["id"]})
    assert resp.status_code == 200

    system_prompt = recorded[0]["create"]["messages"][0]["content"]
    assert "【超限尾部哨兵】" not in system_prompt
    marker = "### 技能 1：超长专家技能（适用场景：验证 1800 字硬截断）\n"
    assert marker in system_prompt
    injected_body = system_prompt.split(marker, 1)[1]
    assert len(injected_body) <= 1800
    assert injected_body.endswith("…")


def test_plan_breakdown_and_feynman_inject_goal_skills_including_reverse_lookup(client, monkeypatch):
    """拆计划与费曼出题/评估（含通过 task_id / reflection_id 反查目标）均正确注入目标 Skill。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "雅思口语 7.5 冲刺"}).json()
    task = client.post(
        "/api/tasks",
        json={"title": "Part 2 串题卡限时 2 分钟练习", "goal_id": goal["id"]},
    ).json()
    reflection = client.post(
        "/api/reflections",
        json={
            "goal_id": goal["id"],
            "task_id": task["id"],
            "user_note": "今天练习了人物类 Part 2 话题，流畅度提升但连接词较单一。",
        },
    ).json()

    client.post(
        "/api/skills",
        json={
            "name": "雅思考官评分标准",
            "description": "按 FC/LR/GRA/PR 四维标准拆解与纠偏",
            "instructions": "【雅思四维标准指令】所有任务拆解、追问与点评须紧扣流畅度、词汇多样性与地道搭配。",
            "bind_goal_id": goal["id"],
        },
    )

    def _responder(info: dict[str, Any]):
        sys_msg = info["create"]["messages"][0]["content"]
        if "极简学习规划教练" in sys_msg:
            return _fake_completion(
                json.dumps(
                    {
                        "stage_summary": "按四维评分标准分步突破口语",
                        "tasks": [{"title": "整理 10 组高分过渡表达", "stage_label": "第1周", "est_mins": 25, "day_offset": 0}],
                    },
                    ensure_ascii=False,
                )
            )
        if "费曼导师" in sys_msg:
            return _fake_completion(
                json.dumps(
                    {
                        "diagnosis": "流畅度已有进步，但地道搭配仍需刻意替换。",
                        "questions": ["如何用更自然的过渡词替代重复的 and then？"],
                    },
                    ensure_ascii=False,
                )
            )
        return _fake_completion(
            json.dumps(
                {
                    "mastery_level": 2,
                    "feedback_list": ["替换思路清晰，建议录音验证语调自然度。"],
                    "knowledge_card": "Part 2 过渡词应优先使用口语化连接表达，避免书面连接词生搬硬套。",
                    "gap_tip": "下一次录音中刻意检查是否重复使用了 3 次以上 then。",
                },
                ensure_ascii=False,
            )
        )

    recorded = _install_mock_openai(monkeypatch, _responder)

    # 1. plan_breakdown 传入 goal_id 注入目标 Skill
    r_plan = client.post(
        "/api/ai/plan-breakdown",
        json={"goal_id": goal["id"], "goal_title": goal["title"], "daily_mins": 45},
    )
    assert r_plan.status_code == 200
    assert "【雅思四维标准指令】" in recorded[0]["create"]["messages"][0]["content"]

    # 1b. plan_breakdown 不传 goal_id 时不注入，传不存在 goal_id 时静默回退不报错
    r_plan_none = client.post(
        "/api/ai/plan-breakdown",
        json={"goal_title": "通用目标", "daily_mins": 30},
    )
    assert r_plan_none.status_code == 200
    assert "【雅思四维标准指令】" not in recorded[1]["create"]["messages"][0]["content"]

    r_plan_missing = client.post(
        "/api/ai/plan-breakdown",
        json={"goal_id": 999999, "goal_title": "已删目标容错", "daily_mins": 30},
    )
    assert r_plan_missing.status_code == 200
    assert "【雅思四维标准指令】" not in recorded[2]["create"]["messages"][0]["content"]

    # 2. feynman_probe 仅传 task_id 反查所属目标并注入 Skill
    r_probe_task = client.post(
        "/api/ai/feynman/probe",
        json={"user_note": "练了 2 分钟连说不卡顿。", "task_id": task["id"]},
    )
    assert r_probe_task.status_code == 200
    assert "【雅思四维标准指令】" in recorded[3]["create"]["messages"][0]["content"]

    # 3. feynman_probe 仅传 reflection_id 反查所属目标并注入 Skill
    r_probe_ref = client.post(
        "/api/ai/feynman/probe",
        json={"user_note": "复盘了人物类串题结构。", "reflection_id": reflection["id"]},
    )
    assert r_probe_ref.status_code == 200
    assert "【雅思四维标准指令】" in recorded[4]["create"]["messages"][0]["content"]

    # 4. feynman_evaluate 仅传 reflection_id 反查所属目标并注入 Skill
    r_eval = client.post(
        "/api/ai/feynman/evaluate",
        json={
            "user_note": "复盘了人物类串题结构。",
            "reflection_id": reflection["id"],
            "qa_pairs": [
                {
                    "question": "如何用更自然的过渡词替代重复的 and then？",
                    "user_answer": "可以用 On top of that 或 What really stood out was。",
                }
            ],
        },
    )
    assert r_eval.status_code == 200
    assert "【雅思四维标准指令】" in recorded[5]["create"]["messages"][0]["content"]


def test_ai_skill_generate_and_condense_flow_and_logging(client, monkeypatch):
    """通道 ③：AI 现场定制生成与超长文档浓缩正确解析 JSON、限长控费、记日志且只读不写库。"""
    _configure_cloud_profile(client)
    goal = client.post(
        "/api/goals",
        json={
            "title": "2026 省考行测冲刺",
            "description": "主攻资料分析与判断推理提速",
            "current_stage": "真题套卷提速期",
        },
    ).json()

    gen_reply = (
        "<think>先梳理考公资料分析与申论核心教学步骤</think>\n"
        "```json\n"
        + json.dumps(
            {
                "name": "省考资料分析速算导师",
                "description": "针对资料分析题型识别、截位直除与错因复盘",
                "instructions": "1. 每次先让考生口述题型与列式思路；\n2. 指出可截位估算步骤与常见时间陷阱；\n3. 最后给出一句速算口诀。",
            },
            ensure_ascii=False,
        )
        + "\n```"
    )
    condense_oversized = "核心规则：" + ("提炼方法论与解题红线。" * 200)  # > 1500 chars
    condense_reply = json.dumps(
        {
            "name": "精炼架构设计助手",
            "description": "浓缩自超长第三方文档的高密度规则",
            "instructions": condense_oversized,
        },
        ensure_ascii=False,
    )

    call_idx = {"n": 0}

    def _responder(_info: dict[str, Any]):
        call_idx["n"] += 1
        if call_idx["n"] == 1:
            return _fake_completion(gen_reply, prompt_tokens=140, completion_tokens=160)
        return _fake_completion(condense_reply, prompt_tokens=320, completion_tokens=180)

    recorded = _install_mock_openai(monkeypatch, _responder)

    # 1. AI 现场定制生成（传 goal_id 自动读取目标标题/简介/当前阶段）
    resp_gen = client.post(
        "/api/ai/skills/generate",
        json={
            "requirement": "帮我做一个资料分析速算与错因纠偏教练，先让我报思路再点评",
            "goal_id": goal["id"],
        },
    )
    assert resp_gen.status_code == 200
    gen_body = resp_gen.json()
    assert gen_body["name"] == "省考资料分析速算导师"
    assert "截位直除" in gen_body["description"]
    assert "截位估算" in gen_body["instructions"]
    assert gen_body["total_tokens"] == 300
    assert gen_body["latency_ms"] >= 0
    assert recorded[0]["create"]["max_tokens"] == 900
    gen_user_prompt = recorded[0]["create"]["messages"][1]["content"]
    assert "2026 省考行测冲刺" in gen_user_prompt
    assert "真题套卷提速期" in gen_user_prompt
    assert "主攻资料分析与判断推理提速" in gen_user_prompt

    log_gen = db_manager.get_last_llm_call()
    assert log_gen is not None
    assert log_gen["feature"] == "skill_generate"
    assert log_gen["ok"] is True

    # 2. 超长文档一键浓缩（输出自动硬控 <= 1500 字，写入 skill_condense 日志）
    resp_cond = client.post(
        "/api/ai/skills/condense",
        json={
            "name": "原始超长文档",
            "raw_text": "废话背景介绍。" * 500 + "核心原则：先定义问题边界，再分步拆解验收。",
        },
    )
    assert resp_cond.status_code == 200
    cond_body = resp_cond.json()
    assert cond_body["name"] == "精炼架构设计助手"
    assert len(cond_body["instructions"]) <= 1500
    assert cond_body["total_tokens"] == 500
    assert recorded[1]["create"]["max_tokens"] == 900

    log_cond = db_manager.get_last_llm_call()
    assert log_cond is not None
    assert log_cond["feature"] == "skill_condense"
    assert log_cond["ok"] is True

    # 两个端点均严格只读不写库
    assert client.get("/api/skills").json() == []


@pytest.mark.parametrize(
    ("path", "payload"),
    [
        ("/api/ai/skills/generate", {"requirement": "帮我定制一个英语精读导师"}),
        ("/api/ai/skills/condense", {"raw_text": "这是一份很长的第三方技能说明文档。"}),
    ],
)
def test_ai_skill_endpoints_unconfigured_return_400_chinese(client, monkeypatch, path, payload):
    """离线未配置模型时，通道 ③ 生成与浓缩端点均返回 400 中文提示且不写日志。"""
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post(path, json=payload)
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert recorded == []
    assert db_manager.get_last_llm_call() is None


# --------------------------------------------------------------------------------------
# 八、Phase 3 · 学习舱低 Token 多模态视觉助教（`POST /api/ai/cabin-ask`，T3.1b）
# --------------------------------------------------------------------------------------

_TINY_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS"


def _create_sample_video_with_subtitle(
    client,
    tmp_path,
    *,
    goal_id: int | None = None,
    name: str = "lecture_03",
) -> dict[str, Any]:
    """在临时目录构造假视频与同目录外挂 `.srt` 字幕，并登记到资料库。"""
    video_file = tmp_path / f"{name}.mp4"
    video_file.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 512)
    srt_file = tmp_path / f"{name}.srt"
    srt_file.write_text(
        "1\n00:01:00,000 --> 00:01:10,000\n这页板书讲解洛必达法则的三个使用前提。\n\n"
        "2\n00:01:12,000 --> 00:01:25,000\n注意分子分母必须同时趋近于零或无穷大。\n",
        encoding="utf-8",
    )
    resp = client.post(
        "/api/resources",
        json={
            "resource_type": "video",
            "source_path": str(video_file),
            "title": "高数第 3 讲 · 洛必达法则",
            "goal_id": goal_id,
        },
    )
    assert resp.status_code == 200
    return resp.json()


def _create_blank_pdf_resource(client, tmp_path, *, goal_id: int | None = None) -> dict[str, Any]:
    """在临时目录用 pypdf 生成 2 页空白 PDF（触发扫描页 `is_scanned_hint=True`）并登记。"""
    from pypdf import PdfWriter

    pdf_file = tmp_path / "scanned_notes.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    writer.add_blank_page(width=595, height=842)
    with pdf_file.open("wb") as handle:
        writer.write(handle)

    resp = client.post(
        "/api/resources",
        json={
            "resource_type": "pdf",
            "source_path": str(pdf_file),
            "title": "扫描版线性代数讲义",
            "goal_id": goal_id,
        },
    )
    assert resp.status_code == 200
    return resp.json()


def test_cabin_ask_unconfigured_and_missing_resource_guards(client, monkeypatch, tmp_path):
    """未配置模型返回 400 且不污染日志；已配置但资料不存在返回 404 且零 Token 浪费。"""
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("ok"))

    resp_off = client.post(
        "/api/ai/cabin-ask",
        json={"resource_id": 1, "question": "这段讲了什么？", "mode": "text"},
    )
    assert resp_off.status_code == 400
    assert resp_off.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert recorded == []
    assert db_manager.get_last_llm_call() is None

    _configure_cloud_profile(client)
    resp_missing = client.post(
        "/api/ai/cabin-ask",
        json={"resource_id": 999999, "question": "这段讲了什么？", "mode": "text"},
    )
    assert resp_missing.status_code == 404
    _assert_chinese(resp_missing.json()["detail"])
    assert recorded == []


def test_cabin_ask_storyboard_injects_manifest_subtitle_skill_and_anti_hallucination(
    client, monkeypatch, tmp_path
):
    """分镜模式：单张图片 + 编号时间索引表 + 0 Token 外挂字幕 + 目标 Skill 注入 + 防幻觉铁律 + cabin_ask 日志。"""
    _configure_cloud_profile(client)
    goal = client.post(
        "/api/goals",
        json={"title": "考研数学一", "current_stage": "极限与导数"},
    ).json()
    client.post(
        "/api/skills",
        json={
            "name": "考研数学导师",
            "description": "强调定理前提与反例排查",
            "instructions": "【考研数学专口令】每次讲解必须先核对定理前提条件，并给出一个易错反例。",
            "bind_goal_id": goal["id"],
        },
    )
    res = _create_sample_video_with_subtitle(client, tmp_path, goal_id=goal["id"])

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            "1. [第1格 01:00] 介绍洛必达法则适用前提。\n2. [第2格 01:15] 分子分母同趋于 0 或无穷。",
            prompt_tokens=240,
            completion_tokens=75,
        ),
    )

    cells = [
        {"index": 1, "timestamp": 60.0, "label": "01:00"},
        {"index": 2, "timestamp": 75.0, "label": "01:15"},
        {"index": 3, "timestamp": 90.0, "label": "01:30"},
    ]
    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": res["id"],
            "question": "按时间顺序提炼这段课程的核心重点",
            "mode": "storyboard",
            "anchor_value": 72.0,
            "image_data_url": _TINY_JPEG_DATA_URL,
            "cell_manifest": cells,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "storyboard"
    assert "[第1格 01:00]" in body["reply"]
    assert body["total_tokens"] == 315
    assert "3 格分镜图" in body["context_used"]
    assert "外挂字幕" in body["context_used"]
    assert "已启用 Skill：考研数学导师" in body["context_used"]

    # 验证硬控参数与多模态单图结构
    assert len(recorded) == 1
    assert recorded[0]["init"]["timeout"] == 30.0
    assert recorded[0]["init"]["max_retries"] == 0
    assert recorded[0]["create"]["max_tokens"] == 800

    messages = recorded[0]["create"]["messages"]
    sys_prompt = messages[0]["content"]
    assert "严禁脑补小字" in sys_prompt
    assert "[第X格 MM:SS]" in sys_prompt
    assert "【考研数学专口令】" in sys_prompt

    user_content = messages[-1]["content"]
    assert isinstance(user_content, list)
    image_blocks = [part for part in user_content if part.get("type") == "image_url"]
    assert len(image_blocks) == 1
    assert image_blocks[0]["image_url"]["url"] == _TINY_JPEG_DATA_URL

    text_blocks = [part["text"] for part in user_content if part.get("type") == "text"]
    assert len(text_blocks) == 1
    assert "第1格（#1）→ 01:00" in text_blocks[0]
    assert "洛必达法则的三个使用前提" in text_blocks[0]

    # 验证 llm_call_log 写入 feature='cabin_ask'
    last_log = db_manager.get_last_llm_call()
    assert last_log is not None
    assert last_log["feature"] == "cabin_ask"
    assert last_log["ok"] is True


def test_cabin_ask_crops_history_extra_context_and_cell_manifest(client, monkeypatch, tmp_path):
    """验证 history 严格保留最近 4 条且单条 <= 500 字，extra_context <= 1200 字，cell_manifest 最多 12 格。"""
    _configure_cloud_profile(client)
    res = _create_sample_video_with_subtitle(client, tmp_path)

    long_history = [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"旧话{i}:" + ("丙" * 700) + f"尾{i}"}
        for i in range(8)
    ]
    long_extra = "补充摘录：" + ("丁" * 1600) + "【超长尾部哨兵】"
    oversized_cells = [
        {"index": idx, "timestamp": float(idx * 10), "label": f"00:{idx * 10:02d}"}
        for idx in range(1, 16)
    ]

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("已基于裁剪后的上下文作答。", prompt_tokens=150, completion_tokens=30),
    )

    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": res["id"],
            "question": "梳理重点",
            "mode": "storyboard",
            "anchor_value": 65.0,
            "image_data_url": _TINY_JPEG_DATA_URL,
            "cell_manifest": oversized_cells,
            "extra_context": long_extra,
            "history": long_history,
        },
    )
    assert resp.status_code == 200
    assert "12 格分镜图" in resp.json()["context_used"]
    assert "摘录/笔记补充" in resp.json()["context_used"]

    sent_messages = recorded[0]["create"]["messages"]
    # 1 system + 4 trimmed history + 1 current multimodal user = 6
    assert len(sent_messages) == 6
    hist_sent = sent_messages[1:5]
    assert [msg["content"][:4] for msg in hist_sent] == [f"旧话{i}:" for i in range(4, 8)]
    for msg in hist_sent:
        assert len(msg["content"]) <= 500

    user_text = sent_messages[-1]["content"][0]["text"]
    assert "第12格（#12）" in user_text
    assert "第13格（#13）" not in user_text
    assert "【超长尾部哨兵】" not in user_text


def test_cabin_ask_rejects_invalid_or_oversized_image_with_400(client, monkeypatch, tmp_path):
    """非法图片前缀或超过 1_500_000 字符的 Base64 图片必须返回 HTTP 400 中文提示，不消耗 Token。"""
    _configure_cloud_profile(client)
    res = _create_sample_video_with_subtitle(client, tmp_path)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("ok"))

    resp_bad_prefix = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": res["id"],
            "question": "帮我看图",
            "mode": "frame",
            "image_data_url": "https://example.com/not-allowed.jpg",
        },
    )
    assert resp_bad_prefix.status_code == 400
    _assert_chinese(resp_bad_prefix.json()["detail"])

    oversized_image = "data:image/jpeg;base64," + ("A" * 1_500_010)
    resp_huge = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": res["id"],
            "question": "帮我看图",
            "mode": "crop",
            "image_data_url": oversized_image,
        },
    )
    assert resp_huge.status_code == 400
    _assert_chinese(resp_huge.json()["detail"])
    assert recorded == []


def test_cabin_ask_vision_unsupported_returns_friendly_400_chinese(client, monkeypatch, tmp_path):
    """纯文本模型收到带图请求报 400/422 时，返回契约指定的通俗中文引导文案（HTTP 400）。"""
    _configure_cloud_profile(client)
    res = _create_sample_video_with_subtitle(client, tmp_path)

    def _raise_bad_request(_info):
        req = httpx.Request("POST", "https://api.example.com/v1/chat/completions")
        http_resp = httpx.Response(400, request=req)
        raise openai.BadRequestError("image_url is not supported by this model", response=http_resp, body=None)

    _install_mock_openai(monkeypatch, _raise_bad_request)

    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": res["id"],
            "question": "解释这张图里的公式",
            "mode": "crop",
            "anchor_value": 65.0,
            "image_data_url": _TINY_JPEG_DATA_URL,
        },
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.VISION_UNSUPPORTED_DETAIL

    last_log = db_manager.get_last_llm_call()
    assert last_log is not None
    assert last_log["feature"] == "cabin_ask"
    assert last_log["ok"] is False
    assert last_log["error_code"] == "vision_unsupported"


def test_cabin_ask_text_mode_and_scanned_pdf_hint(client, monkeypatch, tmp_path):
    """纯文本模式绝不附带 image_url 块；扫描版 PDF 自动注入扫描页提示，不抛异常。"""
    _configure_cloud_profile(client)
    pdf_res = _create_blank_pdf_resource(client, tmp_path)

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            "第 1 页暂无可提取文本，建议点击「拍当前页」或「框选放大」后再提问。",
            prompt_tokens=95,
            completion_tokens=28,
        ),
    )

    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": pdf_res["id"],
            "question": "这一页讲了什么定理？",
            "mode": "text",
            "anchor_value": 1,
            "image_data_url": _TINY_JPEG_DATA_URL,  # text 模式下应忽略图片，绝不发送 image_url
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "text"
    assert "纯文本模式" in body["context_used"]
    assert "扫描页提示" in body["context_used"]

    user_content = recorded[0]["create"]["messages"][-1]["content"]
    assert isinstance(user_content, str)
    assert "扫描版" in user_content


# --------------------------------------------------------------------------------------
# 九、Phase 3 · T3.1c 配套讲义融合问答 + 长视频分段/全篇总结流水线与本地缓存
# --------------------------------------------------------------------------------------

def _create_text_pdf_resource(
    client,
    tmp_path,
    pages: list[str | None],
    *,
    filename: str = "handout_slides.pdf",
    title: str = "高等数学配套讲义",
    goal_id: int | None = None,
) -> dict[str, Any]:
    """在临时目录生成含真实可抽取文本页的 PDF 并登记到资料库。"""
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    for text in pages:
        page = writer.add_blank_page(width=612, height=792)
        if text is None:
            continue
        font = DictionaryObject()
        font[NameObject("/Type")] = NameObject("/Font")
        font[NameObject("/Subtype")] = NameObject("/Type1")
        font[NameObject("/BaseFont")] = NameObject("/Helvetica")
        font_ref = writer._add_object(font)
        resources = DictionaryObject()
        fonts = DictionaryObject()
        fonts[NameObject("/F1")] = font_ref
        resources[NameObject("/Font")] = fonts
        page[NameObject("/Resources")] = resources
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1"))
        page[NameObject("/Contents")] = writer._add_object(stream)

    pdf_file = tmp_path / filename
    with pdf_file.open("wb") as handle:
        writer.write(handle)

    resp = client.post(
        "/api/resources",
        json={
            "resource_type": "pdf",
            "source_path": str(pdf_file),
            "title": title,
            "goal_id": goal_id,
        },
    )
    assert resp.status_code == 200
    return resp.json()


def test_cabin_ask_fuses_handout_current_page_only_within_1000_chars(client, monkeypatch, tmp_path):
    """`cabin-ask` 携带配套 PDF 讲义时仅抽当前页（window=0、≤1000 字），并在 `context_used` 透明标注。"""
    _configure_cloud_profile(client)
    video_res = _create_sample_video_with_subtitle(client, tmp_path)
    long_page2 = "P2_TARGET_FORMULA " + ("TaylorSeriesTerm " * 80) + "P2_TAIL_OVERFLOW_SENTINEL"
    pdf_res = _create_text_pdf_resource(
        client,
        tmp_path,
        [
            "P1_NEIGHBOR_SHOULD_NOT_APPEAR introduction overview",
            long_page2,
            "P3_NEIGHBOR_SHOULD_NOT_APPEAR appendix exercises",
        ],
    )

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("结合视频与配套讲义第 2 页公式，推导步骤如下。", prompt_tokens=180, completion_tokens=45),
    )

    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": video_res["id"],
            "question": "视频里这步变换和讲义第 2 页的公式怎么对应？",
            "mode": "text",
            "anchor_value": 65.0,
            "handout_resource_id": pdf_res["id"],
            "handout_page": 2,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert "配套讲义第 2 页" in body["context_used"]

    user_text = recorded[0]["create"]["messages"][-1]["content"]
    assert isinstance(user_text, str)
    assert "P2_TARGET_FORMULA" in user_text
    assert "P1_NEIGHBOR_SHOULD_NOT_APPEAR" not in user_text
    assert "P3_NEIGHBOR_SHOULD_NOT_APPEAR" not in user_text
    assert "P2_TAIL_OVERFLOW_SENTINEL" not in user_text


def test_cabin_summarize_chunk_range_subtitles_handout_skill_and_max_tokens(client, monkeypatch, tmp_path):
    """长视频单段提炼：仅抽指定时间窗字幕 + 分镜索引 + 讲义 + 目标 Skill，`max_tokens=500` 且只读不写缓存。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "考研数学一"}).json()
    client.post(
        "/api/skills",
        json={
            "name": "高数精炼助手",
            "description": "提炼定理前提与反例",
            "instructions": "【高数提炼口令】每段必标明核心定理前提条件。",
            "bind_goal_id": goal["id"],
        },
    )

    video_file = tmp_path / "long_lecture.mp4"
    video_file.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 512)
    srt_file = tmp_path / "long_lecture.srt"
    srt_file.write_text(
        "1\n00:01:00,000 --> 00:01:12,000\n第一段核心：洛必达法则与未定式识别。\n\n"
        "2\n00:15:00,000 --> 00:15:10,000\n第二段越界内容：泰勒展开余项估计不应出现在第一段。\n",
        encoding="utf-8",
    )
    video_res = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(video_file), "goal_id": goal["id"]},
    ).json()
    pdf_res = _create_text_pdf_resource(
        client,
        tmp_path,
        ["Handout Page 1 LHopital rule theorem prerequisites and notes"],
    )

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            "- [01:00] 介绍洛必达法则适用前提与 0/0 未定式识别。\n- [03:20] 结合讲义第 1 页核对去心邻域可导条件。",
            prompt_tokens=210,
            completion_tokens=68,
        ),
    )

    resp = client.post(
        "/api/ai/cabin-summarize-chunk",
        json={
            "resource_id": video_res["id"],
            "window_index": 1,
            "total_windows": 4,
            "start_sec": 0,
            "end_sec": 600,
            "image_data_url": _TINY_JPEG_DATA_URL,
            "cell_manifest": [
                {"index": 1, "timestamp": 60.0, "label": "01:00"},
                {"index": 2, "timestamp": 200.0, "label": "03:20"},
            ],
            "handout_resource_id": pdf_res["id"],
            "handout_page": 1,
            "include_handout": True,
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["window_index"] == 1
    assert body["span_label"] == "00:00 ~ 10:00"
    assert "[01:00]" in body["chunk_summary"]
    assert body["total_tokens"] == 278

    assert recorded[0]["create"]["max_tokens"] == 500
    assert recorded[0]["init"]["timeout"] == 30.0
    assert recorded[0]["init"]["max_retries"] == 0

    sys_prompt = recorded[0]["create"]["messages"][0]["content"]
    assert "【高数提炼口令】" in sys_prompt
    user_parts = recorded[0]["create"]["messages"][-1]["content"]
    assert isinstance(user_parts, list)
    assert any(p.get("type") == "image_url" for p in user_parts)
    user_text = next(p["text"] for p in user_parts if p.get("type") == "text")
    assert "洛必达法则与未定式识别" in user_text
    assert "泰勒展开余项估计不应出现在第一段" not in user_text
    assert "Handout Page 1 LHopital rule" in user_text

    # 校验写入 cabin_summary_chunk 日志且不自动写入全篇缓存
    last_log = db_manager.get_last_llm_call()
    assert last_log is not None and last_log["feature"] == "cabin_summary_chunk" and last_log["ok"] is True
    assert client.get(f"/api/resources/{video_res['id']}/summary").json() is None


def test_cabin_summarize_full_video_single_and_chunks_persist_cache(client, monkeypatch, tmp_path):
    """全篇总结支持短视频一步总结与长视频 6 段纯文本汇总，均限 `max_tokens=1200` 并自动写入本地缓存。"""
    _configure_cloud_profile(client)
    video_res = _create_sample_video_with_subtitle(client, tmp_path)
    pdf_res = _create_text_pdf_resource(
        client,
        tmp_path,
        ["Companion handout key theorem and common pitfalls summary"],
    )

    sample_md = (
        "### 课程总览\n本课系统讲解洛必达法则的适用边界。\n\n"
        "### 章节重点与时间轴\n- [01:00] 三个使用前提\n- [01:12] 零比零型与无穷比无穷型\n\n"
        "### 核心概念 / 公式与易错红线\n- 先验证极限存在性再求导\n\n"
        "### 建议复核与框选细看\n- 复核 [01:12] 处例题步骤"
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(sample_md, prompt_tokens=300, completion_tokens=140),
    )

    # 1. 短视频一步总结（带单张分镜图）
    r_single = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": video_res["id"],
            "span_label": "00:00 ~ 08:00",
            "mode": "video_single",
            "image_data_url": _TINY_JPEG_DATA_URL,
            "cell_manifest": [{"index": 1, "timestamp": 60.0, "label": "01:00"}],
            "start_sec": 0,
            "end_sec": 480,
        },
    )
    assert r_single.status_code == 200, r_single.text
    single_body = r_single.json()
    assert single_body["resource_id"] == video_res["id"]
    assert "### 课程总览" in single_body["summary_markdown"]
    assert single_body["total_tokens"] == 440
    assert recorded[0]["create"]["max_tokens"] == 1200

    # 验证已落盘本地缓存
    cached = client.get(f"/api/resources/{video_res['id']}/summary").json()
    assert cached["summary_markdown"] == single_body["summary_markdown"]

    # 2. 长视频多段纯文本汇总（最多 6 段、每段 ≤ 1200 字、不发图片、累计 prior_tokens）
    chunks = [f"段{i}:" + ("要" * 1300) + f"尾{i}" for i in range(1, 9)]
    r_chunks = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": video_res["id"],
            "span_label": "00:00 ~ 48:00",
            "mode": "video_chunks",
            "chunk_summaries": chunks,
            "handout_resource_id": pdf_res["id"],
            "handout_page": 1,
            "include_handout": True,
            "prior_tokens": 880,
            "prior_latency_ms": 2100,
        },
    )
    assert r_chunks.status_code == 200, r_chunks.text
    chunks_body = r_chunks.json()
    assert chunks_body["total_tokens"] == 440 + 880
    assert "6 段" in chunks_body["mode_label"]
    assert "配套讲义第 1 页" in chunks_body["context_used"]

    # 纯文本汇总严禁发送 image_url 且只保留前 6 段
    synth_user = recorded[1]["create"]["messages"][-1]["content"]
    assert isinstance(synth_user, str)
    assert "段6:" in synth_user
    assert "段7:" not in synth_user
    assert "尾1" not in synth_user  # 单段 > 1200 字已被截断

    last_log = db_manager.get_last_llm_call()
    assert last_log is not None and last_log["feature"] == "cabin_summary_full" and last_log["ok"] is True


def test_cabin_summarize_full_pdf_range_and_scanned_only_400(client, monkeypatch, tmp_path):
    """PDF 章节总结 0 视觉 Token 落盘缓存；纯扫描版 PDF 直接返回清晰中文 400 且零 LLM 消耗。"""
    _configure_cloud_profile(client)
    text_pdf = _create_text_pdf_resource(
        client,
        tmp_path,
        [
            "Page 1 Eigenvalues and eigenvectors definition for square matrices",
            "Page 2 Characteristic polynomial determinant computation examples",
            None,
        ],
        filename="linear_alg.pdf",
        title="线性代数精讲",
    )
    scanned_pdf = _create_blank_pdf_resource(client, tmp_path)

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            "### 课程总览\n梳理特征值与特征向量的计算主线。\n\n"
            "### 章节重点与时间轴\n- 第 1 页 给出特征值定义\n- 第 2 页 讲解特征多项式求法\n\n"
            "### 核心概念 / 公式与易错红线\n- 特征向量不能为零向量\n\n"
            "### 建议复核与框选细看\n- 第 3 页为扫描页，建议在阅读器拍图查看",
            prompt_tokens=220,
            completion_tokens=110,
        ),
    )

    ok = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": text_pdf["id"],
            "mode": "pdf_range",
            "start_page": 1,
            "end_page": 3,
        },
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert "0 视觉 Token" in body["mode_label"]
    assert "第 1~3 页" in body["span_label"]
    assert body["total_tokens"] == 330
    assert isinstance(recorded[0]["create"]["messages"][-1]["content"], str)
    assert "[第 1 页]" in recorded[0]["create"]["messages"][-1]["content"]

    # 纯扫描版 PDF 必须被 0 Token 拦截并返回清晰中文 400
    bad_scanned = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": scanned_pdf["id"],
            "mode": "pdf_range",
            "start_page": 1,
            "end_page": 2,
        },
    )
    assert bad_scanned.status_code == 400
    assert bad_scanned.json()["detail"] == ai_service.PDF_SCANNED_ONLY_DETAIL
    assert len(recorded) == 1  # 纯扫描拦截绝不调用大模型


def test_cabin_summarize_endpoints_unconfigured_return_400(client, monkeypatch, tmp_path):
    """未配置大模型时，分段与全篇总结端点均返回 400 中文提示且不写日志。"""
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("ok"))
    video_res = _create_sample_video_with_subtitle(client, tmp_path)

    r1 = client.post(
        "/api/ai/cabin-summarize-chunk",
        json={
            "resource_id": video_res["id"],
            "window_index": 1,
            "total_windows": 2,
            "start_sec": 0,
            "end_sec": 300,
        },
    )
    assert r1.status_code == 400
    assert r1.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL

    r2 = client.post(
        "/api/ai/cabin-summarize-full",
        json={"resource_id": video_res["id"], "mode": "video_single"},
    )
    assert r2.status_code == 400
    assert r2.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert recorded == []
    assert db_manager.get_last_llm_call() is None


def test_reasoning_model_gets_headroom_and_auto_recovers_truncated_content(client, monkeypatch, tmp_path):
    """回归测试：T3.1d 起分段提炼 auto 自动关闭思考链；未知模型思考耗尽空正文时自动放宽重试 1 次。"""
    video_res = _create_sample_video_with_subtitle(client, tmp_path)

    # 1. DeepSeek 官方端点 + auto：分段提炼按契约 3.3 自动「极速关闭」思考链（500 / 30s + thinking disabled）
    client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "ds-flash",
                "profiles": [
                    {
                        "id": "ds-flash",
                        "name": "DeepSeek 官方",
                        "provider": "deepseek",
                        "base_url": "https://api.deepseek.com",
                        "api_key": "sk-mock-ds-flash",
                        "model": "deepseek-flash",
                    }
                ],
            }
        },
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("- [00:10] 核心要点一\n- [00:45] 核心要点二", prompt_tokens=747, completion_tokens=312),
    )
    resp = client.post(
        "/api/ai/cabin-summarize-chunk",
        json={
            "resource_id": video_res["id"],
            "window_index": 1,
            "total_windows": 3,
            "start_sec": 0,
            "end_sec": 480,
        },
    )
    assert resp.status_code == 200, resp.text
    assert recorded[0]["create"]["max_tokens"] == 500
    assert recorded[0]["init"]["timeout"] == 30.0
    assert recorded[0]["create"]["extra_body"] == {"thinking": {"type": "disabled"}}
    assert resp.json()["total_tokens"] == 1059

    # 2. 未知自定义模型首次因思考耗尽 max_tokens 返回 content="" + finish_reason="length"，应自动重试 1 次成功并累加 Token
    client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "mystery-m",
                "profiles": [
                    {
                        "id": "mystery-m",
                        "name": "自定义思考模型",
                        "provider": "openai",
                        "base_url": "https://api.example.com/v1",
                        "api_key": "sk-mock-mystery",
                        "model": "custom-mystery-model",
                    }
                ],
            }
        },
    )
    call_idx = {"n": 0}

    def _responder(_info):
        call_idx["n"] += 1
        if call_idx["n"] == 1:
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        finish_reason="length",
                        message=SimpleNamespace(content="", reasoning_content="正在深度思考分镜画面..."),
                    )
                ],
                usage=SimpleNamespace(prompt_tokens=700, completion_tokens=500, total_tokens=1200),
            )
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    finish_reason="stop",
                    message=SimpleNamespace(content="- [00:20] 重试后成功输出的正文要点", reasoning_content="精简思考"),
                )
            ],
            usage=SimpleNamespace(prompt_tokens=700, completion_tokens=260, total_tokens=960),
        )

    rec2 = _install_mock_openai(monkeypatch, _responder)
    retry_resp = client.post(
        "/api/ai/cabin-summarize-chunk",
        json={
            "resource_id": video_res["id"],
            "window_index": 1,
            "total_windows": 2,
            "start_sec": 0,
            "end_sec": 300,
        },
    )
    assert retry_resp.status_code == 200, retry_resp.text
    assert len(rec2) == 2
    assert rec2[0]["create"]["max_tokens"] == 500
    assert rec2[1]["create"]["max_tokens"] >= 4096
    assert "重试后成功输出" in retry_resp.json()["chunk_summary"]
    assert retry_resp.json()["total_tokens"] == 2160





# --------------------------------------------------------------------------------------
# 九、Phase 3 · T3.1d 五档思考强度（DeepSeek 映射 / Skill 自动升档 / extra_body 静默降级）
# --------------------------------------------------------------------------------------

def _configure_profile(
    client,
    *,
    profile_id: str = "ds-official",
    name: str = "DeepSeek 官方",
    provider: str = "deepseek",
    base_url: str = "https://api.deepseek.com/v1",
    model: str = "deepseek-chat",
    thinking_effort: str | None = None,
) -> None:
    """在隔离库中配置并启用指定厂商 / 端点 / 默认思考档位的模型配置。"""
    profile: dict[str, Any] = {
        "id": profile_id,
        "name": name,
        "provider": provider,
        "base_url": base_url,
        "model": model,
        "api_key": "sk-mock-thinking",
    }
    if thinking_effort is not None:
        profile["thinking_effort"] = thinking_effort
    resp = client.put(
        "/api/settings",
        json={"llm": {"active_profile_id": profile_id, "profiles": [profile]}},
    )
    assert resp.status_code == 200, resp.text


def test_settings_persist_thinking_effort_with_auto_fallback(client):
    """`thinking_effort` 持久化：显式档位可存可读、半量提交保留旧档、旧配置缺省回落 auto、非法值 422。"""
    resp = client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "ds-effort",
                "profiles": [
                    {
                        "id": "ds-effort",
                        "name": "DeepSeek 深度档",
                        "provider": "deepseek",
                        "base_url": "https://api.deepseek.com/v1",
                        "model": "deepseek-chat",
                        "api_key": "sk-mock",
                        "thinking_effort": "high",
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200
    assert resp.json()["llm"]["profiles"][0]["thinking_effort"] == "high"

    # 半量提交（不带 thinking_effort）不得把深度档重置为 auto
    kept = client.put(
        "/api/settings",
        json={
            "llm": {
                "profiles": [
                    {
                        "id": "ds-effort",
                        "name": "DeepSeek 深度档（改名）",
                        "provider": "deepseek",
                        "base_url": "https://api.deepseek.com/v1",
                        "model": "deepseek-chat",
                    }
                ]
            }
        },
    )
    item = kept.json()["llm"]["profiles"][0]
    assert item["thinking_effort"] == "high"
    assert item["name"] == "DeepSeek 深度档（改名）"

    # 旧配置（无该字段）读取时回落 auto
    legacy = client.put(
        "/api/settings",
        json={
            "llm": {
                "profiles": [
                    {
                        "id": "legacy-profile",
                        "name": "旧配置",
                        "provider": "openai",
                        "base_url": "https://api.example.com/v1",
                        "model": "gpt-4o-mini",
                    }
                ]
            }
        },
    )
    assert legacy.json()["llm"]["profiles"][0]["thinking_effort"] == "auto"

    bad = client.put(
        "/api/settings",
        json={"llm": {"profiles": [{"id": "bad-effort", "thinking_effort": "extreme"}]}},
    )
    assert bad.status_code == 422
    _assert_chinese(bad.json()["detail"])


def test_deepseek_thinking_effort_maps_extra_body_and_limits(client, monkeypatch, tmp_path):
    """DeepSeek 官方端点：none → thinking disabled，low/high/max → enabled + reasoning_effort，并放宽额度/超时。"""
    _configure_profile(client, thinking_effort="auto")
    video_res = _create_sample_video_with_subtitle(client, tmp_path)

    cases = {
        "none": ({"thinking": {"type": "disabled"}}, 800, 30.0),
        "low": ({"thinking": {"type": "enabled"}, "reasoning_effort": "low"}, 2000, 60.0),
        "high": ({"thinking": {"type": "enabled"}, "reasoning_effort": "high"}, 4096, 90.0),
        "max": ({"thinking": {"type": "enabled"}, "reasoning_effort": "max"}, 8192, 120.0),
    }

    for effort, (expected_body, expected_tokens, expected_timeout) in cases.items():
        recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答正文"))
        resp = client.post(
            "/api/ai/cabin-ask",
            json={
                "resource_id": video_res["id"],
                "question": "这段字幕讲了什么？",
                "mode": "text",
                "thinking_effort": effort,
            },
        )
        assert resp.status_code == 200, resp.text
        assert recorded[0]["create"]["extra_body"] == expected_body
        assert recorded[0]["create"]["max_tokens"] == expected_tokens
        assert recorded[0]["init"]["timeout"] == expected_timeout
        assert recorded[0]["init"]["max_retries"] == 0


def test_thinking_effort_priority_request_over_profile_and_profile_over_auto(client, monkeypatch, tmp_path):
    """优先级：请求显式档 > 模型全局默认档 > 系统 auto 智能策略。"""
    _configure_profile(client, thinking_effort="max")
    video_res = _create_sample_video_with_subtitle(client, tmp_path)

    # 只传 auto → 采用模型全局默认 max
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答"))
    resp = client.post(
        "/api/ai/cabin-ask",
        json={"resource_id": video_res["id"], "question": "讲讲这页", "thinking_effort": "auto"},
    )
    assert resp.status_code == 200, resp.text
    assert recorded[0]["create"]["extra_body"]["reasoning_effort"] == "max"

    # 请求显式 low → 覆盖模型默认 max
    recorded2 = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答"))
    resp2 = client.post(
        "/api/ai/cabin-ask",
        json={"resource_id": video_res["id"], "question": "讲讲这页", "thinking_effort": "low"},
    )
    assert resp2.status_code == 200, resp2.text
    assert recorded2[0]["create"]["extra_body"]["reasoning_effort"] == "low"
    assert recorded2[0]["create"]["max_tokens"] == 2000


def test_cabin_summary_auto_effort_uses_skill_upgrade_and_context_annotation(client, monkeypatch, tmp_path):
    """auto 智能档：全篇复盘有激活 Skill 自动升 high，无 Skill 回落 low，并在 context_used 透明标注。"""
    _configure_profile(client)
    goal = client.post("/api/goals", json={"title": "考公资料分析"}).json()
    client.post(
        "/api/skills",
        json={
            "name": "资料分析速算教练",
            "description": "强调基期量与拉动增长率口径",
            "instructions": "【资料分析专口令】先统一口径，再套速算公式，最后核对单位。",
            "bind_goal_id": goal["id"],
        },
    )
    with_skill = _create_sample_video_with_subtitle(client, tmp_path, goal_id=goal["id"], name="lecture_skill")
    no_skill = _create_sample_video_with_subtitle(client, tmp_path, name="lecture_plain")

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("### 课程核心脉络与考情定位\n- 测试正文"),
    )
    resp = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": with_skill["id"],
            "mode": "video_chunks",
            "chunk_summaries": ["段1：[00:10] 基期量速算"],
        },
    )
    assert resp.status_code == 200, resp.text
    assert recorded[0]["create"]["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "high"}
    assert recorded[0]["create"]["max_tokens"] == 4800
    assert recorded[0]["init"]["timeout"] == 90.0
    assert "思考强度：深度" in resp.json()["context_used"]

    recorded2 = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("### 课程核心脉络与考情定位\n- 测试正文"),
    )
    resp2 = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": no_skill["id"],
            "mode": "video_chunks",
            "chunk_summaries": ["段1：[00:10] 基期量速算"],
        },
    )
    assert resp2.status_code == 200, resp2.text
    assert recorded2[0]["create"]["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "low"}
    assert recorded2[0]["create"]["max_tokens"] == 2400
    assert recorded2[0]["init"]["timeout"] == 60.0
    assert "思考强度：轻度" in resp2.json()["context_used"]


def test_plain_model_never_receives_extra_body(client, monkeypatch, tmp_path):
    """非 DeepSeek 的普通模型（gpt-4o-mini）在 auto 下绝不传 extra_body，也不放大额度。"""
    _configure_profile(
        client,
        profile_id="gpt-plain",
        name="GPT 普通模型",
        provider="openai",
        base_url="https://api.openai.com/v1",
        model="gpt-4o-mini",
    )
    video_res = _create_sample_video_with_subtitle(client, tmp_path)

    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答"))
    resp = client.post(
        "/api/ai/cabin-ask",
        json={"resource_id": video_res["id"], "question": "这段讲了什么", "mode": "text"},
    )
    assert resp.status_code == 200, resp.text
    assert "extra_body" not in recorded[0]["create"]
    assert recorded[0]["create"]["max_tokens"] == 800
    assert recorded[0]["init"]["timeout"] == 30.0


def test_extra_body_rejected_is_stripped_and_retried_silently(client, monkeypatch, tmp_path):
    """带 extra_body 被上游 400 拒绝时，自动剥离后静默重试 1 次并正常返回。"""
    _configure_profile(client)
    video_res = _create_sample_video_with_subtitle(client, tmp_path)
    calls = {"n": 0}

    def _responder(_info):
        calls["n"] += 1
        if calls["n"] == 1:
            http_resp = httpx.Response(
                400,
                request=httpx.Request("POST", "https://api.deepseek.com/v1/chat/completions"),
            )
            raise openai.BadRequestError("extra_body is not supported", response=http_resp, body=None)
        return _fake_completion("剥离后正常返回")

    recorded = _install_mock_openai(monkeypatch, _responder)
    resp = client.post(
        "/api/ai/cabin-ask",
        json={
            "resource_id": video_res["id"],
            "question": "讲讲这页重点",
            "mode": "text",
            "thinking_effort": "high",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["reply"] == "剥离后正常返回"
    assert len(recorded) == 2
    assert recorded[0]["create"]["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "high"}
    assert "extra_body" not in recorded[1]["create"]
    assert db_manager.get_last_llm_call()["ok"] is True


# --------------------------------------------------------------------------------------
# 十、Phase 3 · T3.1d 学霸级 `video_transcript` 精准听课全篇复盘
# --------------------------------------------------------------------------------------

_TRANSCRIPT_MD = (
    "### 课程核心脉络与考情定位\n本课聚焦资料分析速算。\n\n"
    "### 完整知识点与解题方法论（带时间轴）\n- [01:00] 基期量三种算法\n\n"
    "### 核心公式、速算口诀与易错红线\n- 化除为乘\n\n"
    "### 自我复盘检验（3 道自测题与答案要点）\n1. 基期量怎么算？答：现期量 / (1 + 增长率)"
)


def test_video_transcript_with_two_whiteboard_images_and_cache(client, monkeypatch, tmp_path):
    """`video_transcript`：均匀抽取全片逐字稿 + 2 张高清板书图视觉校准 + 四段学霸讲义 + 自动缓存。"""
    _configure_profile(client)
    goal = client.post("/api/goals", json={"title": "资料分析冲刺"}).json()
    client.post(
        "/api/skills",
        json={
            "name": "资料分析速算教练",
            "instructions": "【资料分析专口令】先统一口径再套公式。",
            "bind_goal_id": goal["id"],
        },
    )
    video_res = _create_sample_video_with_subtitle(client, tmp_path, goal_id=goal["id"])

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(_TRANSCRIPT_MD, prompt_tokens=900, completion_tokens=400),
    )
    resp = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": video_res["id"],
            "mode": "video_transcript",
            "span_label": "全片",
            "image_data_url": _TINY_JPEG_DATA_URL,
            "extra_images": [_TINY_JPEG_DATA_URL],
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["mode_label"] == "精准听课全篇复盘"
    assert "### 自我复盘检验（3 道自测题与答案要点）" in body["summary_markdown"]
    assert "全片逐字稿 2 句" in body["context_used"]
    assert "2 张高清板书校准图" in body["context_used"]
    assert "已启用 Skill：资料分析速算教练" in body["context_used"]
    assert "思考强度：深度" in body["context_used"]

    call = recorded[0]["create"]
    assert call["max_tokens"] == 6144  # 2200 基础 × 4（high 档）后封顶 6144
    system_prompt = call["messages"][0]["content"]
    assert "视觉校准语音铁律" in system_prompt
    assert "### 课程核心脉络与考情定位" in system_prompt
    assert "### 完整知识点与解题方法论（带时间轴）" in system_prompt
    assert "### 核心公式、速算口诀与易错红线" in system_prompt
    assert "### 自我复盘检验（3 道自测题与答案要点）" in system_prompt
    assert "严禁满屏输出「字迹较密建议复核」" in system_prompt
    assert "【资料分析专口令】" in system_prompt

    user_content = call["messages"][-1]["content"]
    assert isinstance(user_content, list)
    assert len([part for part in user_content if part.get("type") == "image_url"]) == 2
    text_block = next(part["text"] for part in user_content if part.get("type") == "text")
    assert "洛必达法则的三个使用前提" in text_block
    assert "高清板书终态图" in text_block

    cached = client.get(f"/api/resources/{video_res['id']}/summary").json()
    assert cached["mode_label"] == "精准听课全篇复盘"
    assert cached["summary_markdown"] == body["summary_markdown"]


def test_video_transcript_text_only_and_missing_subtitle_guard(client, monkeypatch, tmp_path):
    """无图时纯文本直出；无字幕时 400 中文引导先转写或挂载字幕。"""
    _configure_profile(client)
    no_sub = tmp_path / "no_sub.mp4"
    no_sub.write_bytes(b"\x00" * 1024)
    no_sub_res = client.post(
        "/api/resources",
        json={"resource_type": "video", "source_path": str(no_sub), "title": "无字幕课程"},
    ).json()

    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion(_TRANSCRIPT_MD))
    blocked = client.post(
        "/api/ai/cabin-summarize-full",
        json={"resource_id": no_sub_res["id"], "mode": "video_transcript"},
    )
    assert blocked.status_code == 400
    assert "语音转写" in blocked.json()["detail"]
    _assert_chinese(blocked.json()["detail"])
    assert recorded == []

    video_res = _create_sample_video_with_subtitle(client, tmp_path)
    ok = client.post(
        "/api/ai/cabin-summarize-full",
        json={"resource_id": video_res["id"], "mode": "video_transcript"},
    )
    assert ok.status_code == 200, ok.text
    user_content = recorded[0]["create"]["messages"][-1]["content"]
    assert isinstance(user_content, str)
    assert "全片逐字稿 2 句" in ok.json()["context_used"]
    assert "张高清板书校准图" not in ok.json()["context_used"]


def test_video_transcript_rejects_more_than_two_extra_images(client, tmp_path):
    """`extra_images` 超过 2 张由 Schema 直接 422 拦截。"""
    _configure_profile(client)
    video_res = _create_sample_video_with_subtitle(client, tmp_path)
    resp = client.post(
        "/api/ai/cabin-summarize-full",
        json={
            "resource_id": video_res["id"],
            "mode": "video_transcript",
            "extra_images": [_TINY_JPEG_DATA_URL, _TINY_JPEG_DATA_URL, _TINY_JPEG_DATA_URL],
        },
    )
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 十一、Phase 3 · T3.2a 贴边伴学条 `Ctrl+V` 截图直问与五档思考强度（`POST /api/ai/chat`）
# --------------------------------------------------------------------------------------

def test_chat_with_clipboard_image_builds_multimodal_message(client, monkeypatch):
    """带截图时最新 user 消息组装为 `[text, image_url]`，`context_used` 透明追加「+ 附带截图」。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(
            "这一步是把无穷比无穷化成可求导形式，所以可以直接用洛必达。",
            prompt_tokens=520,
            completion_tokens=70,
        ),
    )

    resp = client.post(
        "/api/ai/chat",
        json={
            "message": "这张截图里这一步为什么成立？",
            "image_data_url": _TINY_JPEG_DATA_URL,
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "洛必达" in body["reply"]
    assert body["context_used"] == f"{ai_service.UNBOUND_CHAT_CONTEXT} + 附带截图"
    assert body["total_tokens"] == 590

    create_args = recorded[0]["create"]
    assert create_args["max_tokens"] == 800
    # 带图默认不干预思考档位（零破旧），绝不携带 extra_body
    assert "extra_body" not in create_args

    messages = create_args["messages"]
    assert len(messages) == 2
    user_content = messages[-1]["content"]
    assert isinstance(user_content, list)
    assert user_content[0] == {"type": "text", "text": "这张截图里这一步为什么成立？"}
    assert user_content[1]["type"] == "image_url"
    assert user_content[1]["image_url"]["url"] == _TINY_JPEG_DATA_URL


def test_chat_with_image_keeps_goal_context_and_skill_marker(client, monkeypatch):
    """截图提问同时绑定目标时，认知卡与 Skill 注入不变，仅在尾部追加截图标记。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "考研数学一", "current_stage": "极限"}).json()
    client.post(
        "/api/skills",
        json={
            "name": "考研数学导师",
            "description": "强调定理前提",
            "instructions": "【考研数学专口令】讲解前先核对定理前提条件。",
            "bind_goal_id": goal["id"],
        },
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion("先核对前提，再求导。", prompt_tokens=180, completion_tokens=30),
    )

    resp = client.post(
        "/api/ai/chat",
        json={
            "message": "截图里这一步用到了哪个前提？",
            "goal_id": goal["id"],
            "image_data_url": _TINY_JPEG_DATA_URL,
        },
    )
    assert resp.status_code == 200, resp.text
    context_used = resp.json()["context_used"]
    assert "考研数学一" in context_used
    assert "已启用 Skill：考研数学导师" in context_used
    assert context_used.endswith(" + 附带截图")

    system_prompt = recorded[0]["create"]["messages"][0]["content"]
    assert "【考研数学专口令】" in system_prompt


def test_chat_rejects_invalid_or_oversized_image_before_llm(client, monkeypatch):
    """非法图片前缀与超过 1.5MB 的截图必须 400 中文提示，且零 Token 消耗。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("ok"))

    bad_prefix = client.post(
        "/api/ai/chat",
        json={"message": "帮我看图", "image_data_url": "https://example.com/not-allowed.jpg"},
    )
    assert bad_prefix.status_code == 400
    _assert_chinese(bad_prefix.json()["detail"])

    oversized = client.post(
        "/api/ai/chat",
        json={"message": "帮我看图", "image_data_url": "data:image/jpeg;base64," + ("A" * 1_500_010)},
    )
    assert oversized.status_code == 400
    _assert_chinese(oversized.json()["detail"])

    assert recorded == []
    assert db_manager.get_last_llm_call() is None


def test_chat_vision_unsupported_returns_friendly_chinese_400(client, monkeypatch):
    """纯文本模型拒绝看图时返回契约友好文案，并写入 `vision_unsupported` 日志。"""
    _configure_cloud_profile(client)

    def _raise_bad_request(_info):
        req = httpx.Request("POST", "https://api.example.com/v1/chat/completions")
        http_resp = httpx.Response(400, request=req)
        raise openai.BadRequestError("image_url is not supported by this model", response=http_resp, body=None)

    _install_mock_openai(monkeypatch, _raise_bad_request)

    resp = client.post(
        "/api/ai/chat",
        json={"message": "解释这张截图", "image_data_url": _TINY_JPEG_DATA_URL},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.VISION_UNSUPPORTED_DETAIL

    last_log = db_manager.get_last_llm_call()
    assert last_log is not None
    assert last_log["feature"] == "chat"
    assert last_log["ok"] is False
    assert last_log["error_code"] == "vision_unsupported"


def test_chat_explicit_thinking_effort_maps_extra_body(client, monkeypatch):
    """显式 `thinking_effort` 在 DeepSeek 官方端点按五档映射 extra_body 并放宽额度/超时。"""
    _configure_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答"))

    resp = client.post(
        "/api/ai/chat",
        json={"message": "把这页公式讲透", "thinking_effort": "high"},
    )
    assert resp.status_code == 200, resp.text
    create_args = recorded[0]["create"]
    assert create_args["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "high"}
    assert create_args["max_tokens"] == 4096
    assert recorded[0]["init"]["timeout"] == 90.0
    assert recorded[0]["init"]["max_retries"] == 0


def test_chat_default_auto_keeps_legacy_behavior_intact(client, monkeypatch):
    """默认 `auto` 且未配置全局档位时：不传 extra_body、额度与超时与旧版完全一致。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("普通回答"))

    resp = client.post("/api/ai/chat", json={"message": "普通提问"})
    assert resp.status_code == 200
    assert resp.json()["context_used"] == ai_service.UNBOUND_CHAT_CONTEXT

    create_args = recorded[0]["create"]
    assert "extra_body" not in create_args
    assert create_args["max_tokens"] == 800
    assert recorded[0]["init"]["timeout"] == 30.0
    # 纯文本消息仍是字符串，绝不带 image_url 块
    assert isinstance(create_args["messages"][-1]["content"], str)


def test_chat_inherits_profile_thinking_effort_when_request_stays_auto(client, monkeypatch):
    """请求不传档位时，模型全局默认档位同样生效（优先级：请求 > 全局 > auto）。"""
    _configure_profile(client, thinking_effort="low")
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("回答"))

    resp = client.post("/api/ai/chat", json={"message": "轻量讲解一下"})
    assert resp.status_code == 200, resp.text
    create_args = recorded[0]["create"]
    assert create_args["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "low"}
    assert create_args["max_tokens"] == 2000
    assert recorded[0]["init"]["timeout"] == 60.0



# --------------------------------------------------------------------------------------
# 十二、Phase 3 · T3.2c 实时听课下课一键复盘总结（`POST /api/ai/live-summarize`）
# --------------------------------------------------------------------------------------

_LIVE_SUMMARY_MD = (
    "### 课程核心脉络与考情定位\n本课聚焦资料分析速算与基期量换算。\n\n"
    "### 完整知识点与解题方法论（带时间轴）\n- [00:01] 基期量三种速算方法\n\n"
    "### 核心公式、速算口诀与易错红线\n- 化除为乘，注意增长率口径\n\n"
    "### 自我复盘检验（3 道自测题与答案要点）\n1. 基期量怎么算？答：现期量 /（1 + 增长率）"
)


def _seed_live_transcript(segments: list[dict[str, Any]], *, elapsed_sec: float) -> None:
    """直接向实时听课内存缓冲注入逐字稿（零音频设备、零真实录音）。"""
    live_asr_service._SEGMENTS.clear()
    live_asr_service._SEGMENTS.extend(dict(item) for item in segments)
    live_asr_service._STATE.update(
        recording=False,
        elapsed_base=float(elapsed_sec),
        session_started=0.0,
        error="",
    )


@pytest.fixture()
def clean_live_transcript():
    """用例前后清空实时听课内存态，杜绝跨用例串味。"""
    live_asr_service._SEGMENTS.clear()
    live_asr_service._STATE.update(
        recording=False,
        elapsed_base=0.0,
        session_started=0.0,
        error="",
        device_name="",
        language="auto",
    )
    yield
    live_asr_service._SEGMENTS.clear()
    live_asr_service._STATE.update(recording=False, elapsed_base=0.0, session_started=0.0, error="")


def test_live_summarize_without_transcript_returns_400(client, monkeypatch, clean_live_transcript):
    """逐字稿为 0 句时返回 400 中文引导，且绝不发起任何模型调用（0 Token 浪费）。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post("/api/ai/live-summarize", json={"title": "四海公考 · 资料分析直播课"})
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.LIVE_SUMMARY_NO_TEXT_DETAIL
    assert "实时听课" in resp.json()["detail"]
    _assert_chinese(resp.json()["detail"])
    assert recorded == []
    assert db_manager.get_last_llm_call() is None

    # 只有空串 / 纯标点片段时同样视为无内容
    live_asr_service._SEGMENTS.extend([{"start": 0.0, "end": 1.0, "text": "   "}])
    blocked = client.post("/api/ai/live-summarize", json={})
    assert blocked.status_code == 400
    assert recorded == []


def test_live_summarize_with_two_images_and_goal_skill(
    client, monkeypatch, clean_live_transcript
):
    """带 2 张抓图 + 目标 Skill：四段讲义 System Prompt、Skill 注入、`high` 档、Token 与句数回传。"""
    _configure_profile(client)  # DeepSeek 官方端点
    goal = client.post("/api/goals", json={"title": "公考资料分析冲刺"}).json()
    client.post(
        "/api/skills",
        json={
            "name": "资料分析速算教练",
            "instructions": "【资料分析专口令】先统一口径再套公式，绝不算错量级。",
            "bind_goal_id": goal["id"],
        },
    )
    _seed_live_transcript(
        [
            {"start": 0.5, "end": 3.0, "text": "今天讲基期量的三种速算方法"},
            {"start": 3.0, "end": 6.5, "text": "第一个方法是化除为乘，注意增长率口径"},
            {"start": 6.5, "end": 9.0, "text": "第二个方法是错位加减法"},
        ],
        elapsed_sec=3420.0,
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(_LIVE_SUMMARY_MD, prompt_tokens=900, completion_tokens=400),
    )

    resp = client.post(
        "/api/ai/live-summarize",
        json={
            "title": "四海公考 · 资料分析直播课",
            "goal_id": goal["id"],
            "extra_images": [_TINY_JPEG_DATA_URL, _TINY_JPEG_DATA_URL],
            "extra_notes": "老师强调增长率口径最容易错。",
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["summary_markdown"] == _LIVE_SUMMARY_MD
    assert body["segment_count"] == 3
    assert body["elapsed_sec"] == 3420.0
    assert body["total_tokens"] == 1300
    assert body["latency_ms"] >= 0
    assert "实时听写 3 句" in body["context_used"]
    assert "时长 57:00" in body["context_used"]
    assert "2 张板书校准图" in body["context_used"]
    assert "补充要点" in body["context_used"]
    assert "已启用 Skill：资料分析速算教练" in body["context_used"]
    assert "思考强度：深度" in body["context_used"]

    create_args = recorded[0]["create"]
    assert create_args["max_tokens"] == 6144  # 2200 基础 × 4（high 档）后封顶 6144
    assert recorded[0]["init"]["timeout"] == 90.0
    assert create_args["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "high"}

    system_prompt = create_args["messages"][0]["content"]
    assert "视觉校准语音铁律" in system_prompt
    assert "### 课程核心脉络与考情定位" in system_prompt
    assert "### 完整知识点与解题方法论（带时间轴）" in system_prompt
    assert "### 核心公式、速算口诀与易错红线" in system_prompt
    assert "### 自我复盘检验（3 道自测题与答案要点）" in system_prompt
    assert "【资料分析专口令】" in system_prompt
    assert "当前学习目标：公考资料分析冲刺" in system_prompt

    user_content = create_args["messages"][-1]["content"]
    assert isinstance(user_content, list)
    assert len([part for part in user_content if part.get("type") == "image_url"]) == 2
    text_block = next(part["text"] for part in user_content if part.get("type") == "text")
    assert "【课程名称】四海公考 · 资料分析直播课" in text_block
    assert "[00:01] 今天讲基期量的三种速算方法" in text_block
    assert "[00:03] 第一个方法是化除为乘，注意增长率口径" in text_block
    assert "老师强调增长率口径最容易错。" in text_block

    last_log = db_manager.get_last_llm_call()
    assert last_log is not None
    assert last_log["feature"] == "cabin_summary_transcript"
    assert last_log["ok"] is True


def test_live_summarize_text_only_maps_max_effort(client, monkeypatch, clean_live_transcript):
    """无抓图时纯文本直出；显式 `max` 档透传 `reasoning_effort=max` 并把额度放到 8192。"""
    _configure_profile(client)
    _seed_live_transcript(
        [{"start": 60.0, "end": 66.0, "text": "第二个方法是错位加减法"}],
        elapsed_sec=125.0,
    )
    recorded = _install_mock_openai(
        monkeypatch, lambda _info: _fake_completion(_LIVE_SUMMARY_MD, prompt_tokens=300, completion_tokens=200)
    )

    resp = client.post(
        "/api/ai/live-summarize",
        json={"thinking_effort": "max"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "张板书校准图" not in body["context_used"]
    assert "思考强度：极致" in body["context_used"]
    assert "时长 02:05" in body["context_used"]
    assert body["segment_count"] == 1

    create_args = recorded[0]["create"]
    assert create_args["max_tokens"] == 8192
    assert create_args["extra_body"] == {"thinking": {"type": "enabled"}, "reasoning_effort": "max"}
    assert isinstance(create_args["messages"][-1]["content"], str)


def test_live_summarize_long_transcript_is_uniformly_sampled(
    client, monkeypatch, clean_live_transcript
):
    """600 句超长直播课逐字稿经 14,000 字上限均匀采样，首 / 中 / 尾全覆盖且 Token 可控。"""
    _configure_profile(client)
    segments = [
        {
            "start": idx * 30.0,
            "end": idx * 30.0 + 20.0,
            "text": f"第{idx + 1}句：资料分析速算与基期量换算的完整讲解内容。",
        }
        for idx in range(600)
    ]
    _seed_live_transcript(segments, elapsed_sec=18000.0)
    recorded = _install_mock_openai(
        monkeypatch, lambda _info: _fake_completion(_LIVE_SUMMARY_MD, prompt_tokens=2600, completion_tokens=700)
    )

    resp = client.post("/api/ai/live-summarize", json={"title": "超长直播课"})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["segment_count"] == 600
    assert "均匀采样" in body["context_used"]
    assert "时长 05:00:00" in body["context_used"]

    text_block = recorded[0]["create"]["messages"][-1]["content"]
    assert isinstance(text_block, str)
    assert "第1句" in text_block
    assert "第600句" in text_block
    assert len(text_block) < 16000


def test_live_summarize_rejects_more_than_two_images(client, clean_live_transcript):
    """`extra_images` 超过 2 张由 Schema 直接 422 拦截，绝不白烧 Token。"""
    _configure_profile(client)
    _seed_live_transcript([{"start": 0.0, "end": 2.0, "text": "基期量"}], elapsed_sec=2.0)

    resp = client.post(
        "/api/ai/live-summarize",
        json={
            "extra_images": [
                _TINY_JPEG_DATA_URL,
                _TINY_JPEG_DATA_URL,
                _TINY_JPEG_DATA_URL,
            ]
        },
    )
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])


def test_live_summarize_rejects_invalid_goal_and_bad_image(client, clean_live_transcript):
    """目标不存在 404；非法图片 Data URL 400 中文，均不发起模型调用。"""
    _configure_profile(client)
    _seed_live_transcript([{"start": 0.0, "end": 2.0, "text": "基期量"}], elapsed_sec=2.0)

    missing_goal = client.post("/api/ai/live-summarize", json={"goal_id": 999999})
    assert missing_goal.status_code == 404
    _assert_chinese(missing_goal.json()["detail"])

    bad_image = client.post(
        "/api/ai/live-summarize",
        json={"extra_images": ["https://example.com/board.png"]},
    )
    assert bad_image.status_code == 400
    _assert_chinese(bad_image.json()["detail"])
