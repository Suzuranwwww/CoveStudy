"""Phase 3 · T3.3c 结构化 AI 拆卡端点（`POST /api/ai/generate-flashcards`）隔离测试。

隔离铁律：
1. 全部用例使用 `conftest.py` 的临时隔离库，**绝不触碰真实 `app/data/ai_study.db`**；
2. 全程 Mock `ai_service.OpenAI`，**绝不发起任何真实公网 / LLM 请求**；
3. 覆盖最小信息原则下的严格容错清洗：空卡丢弃、front 去重、字段硬截断、`max_cards` 截断、
   畸形 `choice` 自动降级为 `qa`，以及 400 / 404 / 422 / 502 全部中文降级与 `llm_call_log` 落库。
"""

from __future__ import annotations

import json
import re
from types import SimpleNamespace
from typing import Any

import pytest

from backend.core import db_manager
from backend.services import ai_service

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ENDPOINT = "/api/ai/generate-flashcards"
_SOURCE_TEXT = "资料分析速算：基期量 = 现期量 ÷ (1 + 增长率)；增长率比较优先看倍数关系，比重变化看两期比重差。"


def _assert_chinese(text: str) -> None:
    """断言提示文案是通俗中文，而非裸英文堆栈。"""
    assert _CJK_RE.search(text or ""), f"期望中文提示，实际收到：{text!r}"


def _configure_cloud_profile(client) -> None:
    """在隔离库中配置并启用一个 OpenAI 兼容云端模型（非 DeepSeek 官方端点）。"""
    resp = client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "flashcards-main",
                "profiles": [
                    {
                        "id": "flashcards-main",
                        "name": "测试拆卡模型",
                        "provider": "deepseek",
                        "base_url": "https://api.example.com/v1",
                        "model": "deepseek-chat",
                        "api_key": "sk-mock-secret-key",
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200, resp.text


def _fake_completion(content: str, *, prompt_tokens: int = 200, completion_tokens: int = 150) -> SimpleNamespace:
    """构造与 OpenAI SDK 一致的补全响应对象（零联网）。"""
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
    )


def _install_mock_openai(monkeypatch, responder) -> list[dict[str, Any]]:
    """替换 `ai_service.OpenAI`，记录每次请求参数，确保绝不联网。"""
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


def _log_rows() -> list[dict[str, Any]]:
    """读取隔离库中本次拆卡的全部 `llm_call_log` 记录（按 id 升序，`ok` 归一为布尔）。"""
    with db_manager.get_connection() as conn:
        rows = conn.execute(
            "SELECT feature, ok, error_code, prompt_tokens, completion_tokens, total_tokens "
            "FROM llm_call_log WHERE feature = 'flashcards_generate' ORDER BY id"
        ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["ok"] = bool(item["ok"])
        result.append(item)
    return result


def _cards_payload(cards: list[dict[str, Any]]) -> str:
    return json.dumps({"cards": cards}, ensure_ascii=False)


def _qa_card(front: str = "基期量公式是什么？", back: str = "基期量 = 现期量 ÷ (1 + 增长率)") -> dict[str, Any]:
    return {"type": "qa", "front": front, "back": back, "options": [], "answer_index": None, "hint": "", "tag": "资料分析"}


# --------------------------------------------------------------------------------------
# 一、正常解析：混合卡型 + `<think>` + Markdown 代码块
# --------------------------------------------------------------------------------------

def test_generate_flashcards_mixed_with_think_and_code_fence(client, monkeypatch):
    """`<think>` 与 ```json 代码块包裹的混合卡型可正确解析，并写入 1 条成功计费日志。"""
    _configure_cloud_profile(client)

    reply = (
        "<think>先剔除寒暄，按最小信息原则拆出 2 个独立知识点</think>\n"
        "下面是拆好的原子闪卡：\n"
        "```json\n"
        + _cards_payload(
            [
                _qa_card(),
                {
                    "type": "choice",
                    "front": "两期比重差公式中，分子为？",
                    "back": "部分增长率 − 整体增长率，再乘以部分占整体比重",
                    "options": ["A·部分增长率−整体增长率", "B·现期量−基期量", "C·增长量÷基期量", "D·1+增长率"],
                    "answer_index": 0,
                    "hint": "比重差先看增长率之差",
                    "tag": "资料分析·比重",
                },
                {
                    "type": "choice",
                    "front": "增长率比较最快的近似方法是？",
                    "back": "比较 现期量÷基期量 的倍数关系",
                    "options": ["看倍数关系", "逐个精算"],
                    "answer_index": 1,
                    "hint": "",
                    "tag": "",
                },
            ]
        )
        + "\n```\n以上卡片均只考一个知识点。"
    )
    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(reply, prompt_tokens=420, completion_tokens=260),
    )

    resp = client.post(
        _ENDPOINT,
        json={
            "source_text": _SOURCE_TEXT,
            "deck_name": "考公·资料分析",
            "card_style": "mixed",
            "max_cards": 12,
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["total_tokens"] == 680
    assert body["latency_ms"] >= 0
    assert len(body["cards"]) == 3

    first = body["cards"][0]
    assert first["type"] == "qa"
    assert first["options"] == [] and first["answer_index"] is None
    assert first["front"] == "基期量公式是什么？"

    second = body["cards"][1]
    assert second["type"] == "choice"
    assert len(second["options"]) == 4
    assert second["answer_index"] == 0
    assert second["tag"] == "资料分析·比重"

    third = body["cards"][2]
    assert third["type"] == "choice" and len(third["options"]) == 2 and third["answer_index"] == 1

    # 控费与请求形状：1800 max_tokens、temperature 0.3、system 提示注入最小信息原则
    create_kwargs = recorded[0]["create"]
    assert create_kwargs["max_tokens"] == 1800
    assert create_kwargs["temperature"] == 0.3
    assert "最小信息原则" in create_kwargs["messages"][0]["content"]
    assert "考公·资料分析" in create_kwargs["messages"][1]["content"]

    rows = _log_rows()
    assert len(rows) == 1
    assert rows[0]["ok"] is True
    assert rows[0]["error_code"] == ""
    assert rows[0]["total_tokens"] == 680
    assert rows[0]["prompt_tokens"] == 420
    assert rows[0]["completion_tokens"] == 260


# --------------------------------------------------------------------------------------
# 二、畸形 choice 卡自动安全降级（绝不崩溃）
# --------------------------------------------------------------------------------------

def test_generate_flashcards_degrades_broken_choice(client, monkeypatch):
    """缺选项 / 选项为空 / answer_index 越界均自动降级为 qa 卡；合法 2 选项卡保持 choice。"""
    _configure_cloud_profile(client)

    reply = _cards_payload(
        [
            {"type": "choice", "front": "缺选项的选择题", "back": "降级为问答卡", "answer_index": 0},
            {
                "type": "choice",
                "front": "选项全空的选择题",
                "back": "降级为问答卡",
                "options": ["", "  ", None],
                "answer_index": 0,
            },
            {
                "type": "choice",
                "front": "下标越界的选择题",
                "back": "降级为问答卡",
                "options": ["甲", "乙", "丙"],
                "answer_index": 3,
            },
            {
                "type": "choice",
                "front": "合法两选项题",
                "back": "保持选择题",
                "options": ["甲", "乙"],
                "answer_index": 1,
            },
        ]
    )
    _install_mock_openai(monkeypatch, lambda _info: _fake_completion(reply))

    resp = client.post(_ENDPOINT, json={"source_text": _SOURCE_TEXT, "card_style": "choice"})
    assert resp.status_code == 200, resp.text
    cards = resp.json()["cards"]
    assert len(cards) == 4

    for card in cards[:3]:
        assert card["type"] == "qa", card
        assert card["options"] == []
        assert card["answer_index"] is None

    assert cards[3]["type"] == "choice"
    assert cards[3]["options"] == ["甲", "乙"]
    assert cards[3]["answer_index"] == 1


# --------------------------------------------------------------------------------------
# 三、去重、硬截断与 max_cards 截断
# --------------------------------------------------------------------------------------

def test_generate_flashcards_dedup_truncate_and_max_cards(client, monkeypatch):
    """front 去重、超长字段硬截断（120/240/60/24）并按 max_cards 截断。"""
    _configure_cloud_profile(client)

    long_front = "基期量公式与速算技巧" * 30
    long_back = "先看倍数关系再精算" * 40
    reply = _cards_payload(
        [
            {"type": "qa", "front": "去重卡", "back": "第一张", "hint": "h" * 200, "tag": "t" * 100},
            {"type": "qa", "front": "去重卡", "back": "重复项应被丢弃"},
            {"type": "qa", "front": long_front, "back": long_back, "hint": "线索" * 80, "tag": "标签" * 40},
            {"type": "qa", "front": "第三张有效卡", "back": "结论"},
            {"type": "qa", "front": "第四张有效卡", "back": "结论"},
            {"type": "qa", "front": "", "back": "空 front 应被丢弃"},
            {"type": "qa", "front": "空 back", "back": "   "},
        ]
    )
    _install_mock_openai(monkeypatch, lambda _info: _fake_completion(reply))

    resp = client.post(_ENDPOINT, json={"source_text": _SOURCE_TEXT, "max_cards": 3})
    assert resp.status_code == 200, resp.text
    cards = resp.json()["cards"]
    assert [card["front"] for card in cards] == ["去重卡", long_front[:119] + "…", "第三张有效卡"]
    assert len(cards) == 3

    for card in cards:
        assert len(card["front"]) <= 120
        assert len(card["back"]) <= 240
        assert len(card["hint"]) <= 60
        assert len(card["tag"]) <= 24


# --------------------------------------------------------------------------------------
# 四、目标绑定：V1.6 Skill 注入与不存在目标 404
# --------------------------------------------------------------------------------------

def test_generate_flashcards_goal_skill_injection_and_missing_goal(client, monkeypatch):
    """绑定 goal_id 时注入该目标激活 Skill；不存在的 goal_id 返回 404 且零 Token 消耗。"""
    _configure_cloud_profile(client)

    goal_resp = client.post("/api/goals", json={"title": "考公上岸"})
    assert goal_resp.status_code == 200, goal_resp.text
    goal_id = goal_resp.json()["id"]

    skill_resp = client.post(
        "/api/skills",
        json={
            "name": "资料分析速算导师",
            "description": "增长率与比重类题目秒杀",
            "instructions": "先判断题型，再套用基期量与比重差公式，最后检查量级与单位。",
            "source_type": "manual",
            "bind_goal_id": goal_id,
        },
    )
    assert skill_resp.status_code == 200, skill_resp.text

    recorded = _install_mock_openai(
        monkeypatch,
        lambda _info: _fake_completion(_cards_payload([_qa_card()])),
    )

    resp = client.post(
        _ENDPOINT,
        json={"source_text": _SOURCE_TEXT, "goal_id": goal_id, "deck_name": "资料分析"},
    )
    assert resp.status_code == 200, resp.text
    system_prompt = recorded[0]["create"]["messages"][0]["content"]
    assert "当前学习目标：考公上岸" in system_prompt
    assert "资料分析速算导师" in system_prompt
    assert "基期量与比重差公式" in system_prompt

    # 有激活 Skill 时 auto 策略升档 high；非 DeepSeek 端点不额外透传 extra_body
    assert "extra_body" not in recorded[0]["create"]

    before = len(_log_rows())
    missing = client.post(_ENDPOINT, json={"source_text": _SOURCE_TEXT, "goal_id": 999999})
    assert missing.status_code == 404
    _assert_chinese(missing.json()["detail"])
    assert len(recorded) == 1
    assert len(_log_rows()) == before


# --------------------------------------------------------------------------------------
# 五、未配置模型 / 坏 JSON / 空卡 / 入参越界
# --------------------------------------------------------------------------------------

def test_generate_flashcards_unconfigured_returns_400_without_calling_llm(client, monkeypatch):
    """未配置激活模型时 400 契约中文提示，不发起调用也不污染心跳日志。"""
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion("{}"))

    resp = client.post(_ENDPOINT, json={"source_text": _SOURCE_TEXT})
    assert resp.status_code == 400
    assert resp.json()["detail"] == ai_service.NOT_CONFIGURED_DETAIL
    assert recorded == []
    assert _log_rows() == []
    assert db_manager.get_last_llm_call() is None


@pytest.mark.parametrize(
    "reply",
    [
        "抱歉，我无法完成这次拆卡。",
        '{"cards": []}',
        '{"cards": [{"type": "qa", "front": "", "back": "只有答案没有题目"}]}',
        '{"items": [{"front": "字段名不对"}]}',
    ],
)
def test_generate_flashcards_bad_or_empty_payload_returns_502(client, monkeypatch, reply):
    """坏 JSON / 空卡 / 字段名不符统一 502 中文提示，并写 1 条 `invalid_json` 失败日志。"""
    _configure_cloud_profile(client)
    _install_mock_openai(monkeypatch, lambda _info: _fake_completion(reply, prompt_tokens=90, completion_tokens=20))

    resp = client.post(_ENDPOINT, json={"source_text": _SOURCE_TEXT})
    assert resp.status_code == 502
    assert resp.json()["detail"] == ai_service.INVALID_JSON_DETAIL
    _assert_chinese(resp.json()["detail"])

    rows = _log_rows()
    assert len(rows) == 1
    assert rows[0]["ok"] is False
    assert rows[0]["error_code"] == "invalid_json"
    assert rows[0]["total_tokens"] == 110


@pytest.mark.parametrize("source_text", ["太短了", "短" * 9, "长" * 10001])
def test_generate_flashcards_source_text_bounds_return_422(client, monkeypatch, source_text):
    """`source_text` 少于 10 字或超过 10000 字返回 422，且零调用零计费。"""
    _configure_cloud_profile(client)
    recorded = _install_mock_openai(monkeypatch, lambda _info: _fake_completion(_cards_payload([_qa_card()])))

    resp = client.post(_ENDPOINT, json={"source_text": source_text})
    assert resp.status_code == 422
    assert recorded == []
    assert _log_rows() == []
