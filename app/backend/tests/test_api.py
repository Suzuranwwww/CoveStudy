"""Phase 1 REST 接口自动化测试。

覆盖：品牌/健康/皮肤 CSS、首页汇总、42 格日历与越界校验、单日明细、
专注开始与结束（后端反算 + 幂等）、设置局部更新与密钥脱敏保活、
API 健康灯四态、模型测试成功与超时降级（全部 Mock，绝不真实联网）、数据导出不含明文密钥。
"""

from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta

import httpx
import openai
import pytest

from backend.core import db_manager
from backend.services import llm_service

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
CURRENT_GOAL = 90


def _assert_chinese(text: str) -> None:
    """断言提示文案包含中文，避免裸抛英文堆栈。"""
    assert text and CJK_RE.search(text), f"提示不是中文：{text!r}"


def _today() -> str:
    return date.today().isoformat()


def _insert_session(started_at: datetime, planned_mins: int = 15) -> int:
    """直接写库构造历史会话（用于验证后端反算逻辑）。"""
    with db_manager.get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO focus_sessions (task_id, started_at, ended_at, planned_mins, actual_mins, completed)
            VALUES (NULL, ?, NULL, ?, 0, 0)
            """,
            (started_at.strftime("%Y-%m-%d %H:%M:%S"), planned_mins),
        )
        return int(cursor.lastrowid)


# --------------------------------------------------------------------------------------
# 一、品牌 / 健康 / 皮肤
# --------------------------------------------------------------------------------------

def test_brand_matches_config_file(client):
    """GET /api/brand 与 config/app_brand.json 完全一致。"""
    from backend.core.brand import BRAND_FILE

    expected = json.loads(BRAND_FILE.read_text(encoding="utf-8"))
    resp = client.get("/api/brand")
    assert resp.status_code == 200
    assert resp.json() == expected


def test_health_ok(client, isolated_db):
    """GET /api/health 返回 ok、版本号与数据库就绪。"""
    assert db_manager.get_db_path() == isolated_db  # 确认测试库隔离生效
    resp = client.get("/api/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["db_ready"] is True
    assert body["version"]


def test_custom_css_empty_when_missing(client):
    """无 custom.css 时返回 200 + 空字符串，绝不 404。"""
    resp = client.get("/api/theme/custom.css")
    assert resp.status_code == 200
    assert resp.text == ""
    assert resp.headers["content-type"].startswith("text/css")


# --------------------------------------------------------------------------------------
# 二、首页汇总
# --------------------------------------------------------------------------------------

def test_home_summary_initial(client):
    """空库首页汇总：Phase 1 字段全 0、默认目标 90、无未结束会话；Phase 2 扩展字段为默认空值。"""
    resp = client.get("/api/home/summary")
    assert resp.status_code == 200
    body = resp.json()
    phase1_fields = {
        "streak_days": 0,
        "today_focus_mins": 0,
        "total_focus_mins": 0,
        "completed_sessions": 0,
        "total_sessions": 0,
        "daily_goal_mins": CURRENT_GOAL,
        "active_session": None,
    }
    for key, expected in phase1_fields.items():
        assert body[key] == expected
    # Phase 2 扩展字段：空库下必须全部为默认空值，绝不报错
    assert body["next_milestone"] is None
    assert body["today_tasks"] == []
    assert body["resume_hint"] is None


def test_home_summary_active_session(client):
    """开始专注后首页返回 active_session，结束后恢复 null。"""
    session_id = client.post("/api/focus/start", json={"planned_mins": 25}).json()["id"]
    active = client.get("/api/home/summary").json()["active_session"]
    assert active is not None
    assert active["id"] == session_id
    assert active["planned_mins"] == 25

    client.post(f"/api/focus/{session_id}/end", json={"completed": True})
    assert client.get("/api/home/summary").json()["active_session"] is None


# --------------------------------------------------------------------------------------
# 三、日历
# --------------------------------------------------------------------------------------

def test_calendar_month_42_grid(client):
    """月历固定 42 格、周一开头、日期连续、当月天数正确。"""
    resp = client.get("/api/calendar/month", params={"year": 2026, "month": 11})
    assert resp.status_code == 200
    body = resp.json()
    days = body["days"]

    assert body["year"] == 2026 and body["month"] == 11
    assert len(days) == 42
    assert days[0]["date"] == "2026-10-26"  # 契约示例：首个周一
    assert datetime.strptime(days[0]["date"], "%Y-%m-%d").weekday() == 0

    parsed = [datetime.strptime(item["date"], "%Y-%m-%d").date() for item in days]
    assert all((parsed[i + 1] - parsed[i]).days == 1 for i in range(41))

    import calendar as py_calendar

    in_month = sum(1 for item in days if item["in_current_month"])
    assert in_month == py_calendar.monthrange(2026, 11)[1]
    assert sum(1 for item in days if item["is_today"]) == 1
    assert all(item["milestones"] == [] for item in days)
    assert all(0.0 <= item["goal_progress"] <= 1.0 for item in days)
    assert body["holiday_covered"] is True
    assert body["daily_goal_mins"] == CURRENT_GOAL

    # 2026-10 的 42 格覆盖国庆休假日与调休班，用于校验休/班角标
    october = client.get("/api/calendar/month", params={"year": 2026, "month": 10}).json()
    oct_days = october["days"]
    assert oct_days[0]["date"] == "2026-09-28"
    assert len(oct_days) == 42

    work_day = next(item for item in oct_days if item["date"] == "2026-10-10")
    assert work_day["holiday_type"] == "work" and work_day["holiday_name"] == "国庆节"
    off_day = next(item for item in oct_days if item["date"] == "2026-10-01")
    assert off_day["holiday_type"] == "off"
    assert off_day["is_festival"] is True and off_day["lunar_label"] == "国庆节"


@pytest.mark.parametrize(
    "params, expect_word",
    [
        ({"year": 1899, "month": 11}, "1900"),
        ({"year": 2100, "month": 11}, "2099"),
        ({"year": 2026, "month": 0}, "1"),
        ({"year": 2026, "month": 13}, "12"),
    ],
)
def test_calendar_month_out_of_range_422(client, params, expect_word):
    """越界年月返回 422 且提示为中文。"""
    resp = client.get("/api/calendar/month", params=params)
    assert resp.status_code == 422
    detail = resp.json()["detail"]
    _assert_chinese(detail)
    assert isinstance(detail, str)


def test_calendar_day_detail(client):
    """单日明细返回农历、休班标记与当日会话列表。"""
    session_id = client.post("/api/focus/start", json={"planned_mins": 30}).json()["id"]
    client.post(f"/api/focus/{session_id}/end", json={"completed": True})

    resp = client.get(f"/api/calendar/day/{_today()}")
    assert resp.status_code == 200
    body = resp.json()
    assert body["date"] == _today()
    assert body["lunar_label"]
    assert body["sessions"][0]["id"] == session_id
    assert body["total_focus_mins"] == body["sessions"][0]["actual_mins"]
    assert body["completed_sessions"] == 1


def test_calendar_day_bad_format_422(client):
    """非法日期返回 422 中文提示。"""
    resp = client.get("/api/calendar/day/2026-13-01")
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 四、专注计时
# --------------------------------------------------------------------------------------

def test_focus_start_defaults(client):
    """不传 planned_mins 时默认 45 分钟，响应字段齐全。"""
    resp = client.post("/api/focus/start", json={})
    assert resp.status_code == 200
    body = resp.json()
    assert body["planned_mins"] == 45
    assert body["task_id"] is None
    assert body["started_at"]
    assert set(body) == {"id", "task_id", "started_at", "planned_mins"}


def test_focus_planned_mins_bounds(client):
    """planned_mins 超出 1~1440 返回 422。"""
    for value in (0, 1441):
        resp = client.post("/api/focus/start", json={"planned_mins": value})
        assert resp.status_code == 422
        _assert_chinese(resp.json()["detail"])


def test_focus_end_backend_calculates_actual_mins(client):
    """actual_mins 由后端按起止时间 ceil 反算（10 分 30 秒 → 11 分钟）。"""
    session_id = _insert_session(datetime.now() - timedelta(minutes=10, seconds=30))
    resp = client.post(f"/api/focus/{session_id}/end", json={"completed": True})
    assert resp.status_code == 200
    body = resp.json()
    assert body["actual_mins"] == 11
    assert body["completed"] is True
    assert body["ended_at"]


def test_focus_end_is_idempotent(client, db):
    """重复结束同一会话不改变 ended_at / actual_mins，也不重复累计。"""
    # 3 分 20 秒 → ceil 后稳定为 4 分钟（留出 1 秒截断抖动余量）
    session_id = _insert_session(datetime.now() - timedelta(minutes=3, seconds=20))
    first = client.post(f"/api/focus/{session_id}/end", json={"completed": True}).json()
    second = client.post(f"/api/focus/{session_id}/end", json={"completed": False}).json()

    assert first["ended_at"] == second["ended_at"]
    assert first["actual_mins"] == second["actual_mins"] == 4
    assert second["completed"] is True  # 已完成标记不被二次调用篡改

    stats = db.get_focus_stats()
    assert stats["total_sessions"] == 1 and stats["total_focus_mins"] == 4


def test_focus_end_missing_404(client):
    """结束不存在的会话返回 404 中文提示。"""
    resp = client.post("/api/focus/999999/end", json={"completed": True})
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 五、设置
# --------------------------------------------------------------------------------------

def test_settings_defaults(client):
    """首次读取返回契约默认值。"""
    resp = client.get("/api/settings")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ui"] == {
        "theme": "warm-paper",
        "accent": "",
        "density": "comfortable",
        "font_scale": "standard",
        "hero_bg_mode": "auto-time",
        "hero_custom_bg": "",
        "app_bg_mode": "none",
        "app_bg_image": "",
        "app_bg_gallery": [],
        "app_bg_opacity": 26,
        "app_bg_blur": 4,
    }
    assert body["focus"] == {"daily_goal_mins": 90, "default_mins": 25}
    assert body["llm"] == {"active_profile_id": "", "profiles": []}


def test_settings_partial_update(client):
    """局部更新只改传入区块，其余保持原值。"""
    resp = client.put("/api/settings", json={"ui": {"theme": "quiet-dark", "density": "compact"}})
    assert resp.status_code == 200
    assert resp.json()["ui"]["theme"] == "quiet-dark"
    assert resp.json()["ui"]["density"] == "compact"
    assert resp.json()["focus"]["daily_goal_mins"] == 90

    resp = client.put("/api/settings", json={"focus": {"daily_goal_mins": 120}})
    assert resp.json()["focus"] == {"daily_goal_mins": 120, "default_mins": 25}
    assert resp.json()["ui"]["theme"] == "quiet-dark"


def test_settings_validation_422(client):
    """越界/非法取值返回 422 中文提示。"""
    for payload in (
        {"focus": {"daily_goal_mins": 999}},
        {"focus": {"default_mins": 1}},
        {"ui": {"theme": "unknown-theme"}},
        {"ui": {"accent": "red"}},
        {"ui": {"font_scale": "huge"}},
    ):
        resp = client.put("/api/settings", json=payload)
        assert resp.status_code == 422, payload
        _assert_chinese(resp.json()["detail"])


def test_settings_font_scale_roundtrip_and_dirty_fallback(client, db):
    """T3.3e：全局两档字号默认 standard、切换 large 持久化、非法值 422 中文提示、脏库值安全回落 standard。"""
    initial = client.get("/api/settings")
    assert initial.status_code == 200
    assert initial.json()["ui"]["font_scale"] == "standard"

    updated = client.put("/api/settings", json={"ui": {"font_scale": "large"}})
    assert updated.status_code == 200
    assert updated.json()["ui"]["font_scale"] == "large"
    assert client.get("/api/settings").json()["ui"]["font_scale"] == "large"

    bad = client.put("/api/settings", json={"ui": {"font_scale": "xl"}})
    assert bad.status_code == 422
    _assert_chinese(bad.json()["detail"])

    # 脏库值安全回落 standard
    db.set_setting("ui.font_scale", "corrupted-value")
    assert client.get("/api/settings").json()["ui"]["font_scale"] == "standard"

    # 切回 standard 并确认可正常落库
    restored = client.put("/api/settings", json={"ui": {"font_scale": "standard"}})
    assert restored.status_code == 200
    assert restored.json()["ui"]["font_scale"] == "standard"


def test_settings_thinking_effort_roundtrip_and_legacy_fallback(client):
    """T3.1d：思考强度五档随模型配置持久化；旧配置缺字段回落 auto；非法档位 422。"""
    profile = {
        "id": "ds-effort",
        "name": "DeepSeek 官方",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-chat",
        "api_key": "sk-effort-secret",
        "thinking_effort": "max",
    }
    resp = client.put("/api/settings", json={"llm": {"active_profile_id": "ds-effort", "profiles": [profile]}})
    assert resp.status_code == 200
    item = resp.json()["llm"]["profiles"][0]
    assert item["thinking_effort"] == "max"
    assert item["api_key_masked"] == "sk-****cret"

    # 重新 GET 仍持久化，且半量提交（不含该字段）不会被重置为 auto
    assert client.get("/api/settings").json()["llm"]["profiles"][0]["thinking_effort"] == "max"
    kept = client.put(
        "/api/settings",
        json={"llm": {"profiles": [{"id": "ds-effort", "name": "改名", "model": "deepseek-chat"}]}},
    )
    assert kept.json()["llm"]["profiles"][0]["thinking_effort"] == "max"

    # 旧配置（含历史遗留的非法值）一律回落 auto
    legacy = client.put(
        "/api/settings",
        json={"llm": {"profiles": [{"id": "legacy", "model": "gpt-4o-mini"}]}},
    )
    assert legacy.json()["llm"]["profiles"][0]["thinking_effort"] == "auto"

    bad = client.put("/api/settings", json={"llm": {"profiles": [{"id": "bad", "thinking_effort": "ultra"}]}})
    assert bad.status_code == 422
    _assert_chinese(bad.json()["detail"])


def test_settings_api_key_masked_and_preserved(client):
    """密钥只出脱敏字段；再次保存不传 key 时原密钥保活，传新 key 才覆盖。"""
    profile = {
        "id": "deepseek-default",
        "name": "DeepSeek 官方",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-chat",
        "api_key": "sk-test-secret-1234",
    }
    resp = client.put(
        "/api/settings",
        json={"llm": {"active_profile_id": "deepseek-default", "profiles": [profile]}},
    )
    assert resp.status_code == 200
    item = resp.json()["llm"]["profiles"][0]
    assert item["has_api_key"] is True
    assert item["api_key_masked"] == "sk-****1234"
    assert "sk-test-secret-1234" not in resp.text

    # 只改名称、不传 api_key → 密钥保活
    profile_no_key = {k: v for k, v in profile.items() if k != "api_key"}
    profile_no_key["name"] = "DeepSeek 官方（改名）"
    resp = client.put(
        "/api/settings",
        json={"llm": {"active_profile_id": "deepseek-default", "profiles": [profile_no_key]}},
    )
    item = resp.json()["llm"]["profiles"][0]
    assert item["name"] == "DeepSeek 官方（改名）"
    assert item["has_api_key"] is True
    assert item["api_key_masked"] == "sk-****1234"

    # 传空字符串也不覆盖
    profile_empty = dict(profile_no_key, api_key="")
    resp = client.put("/api/settings", json={"llm": {"profiles": [profile_empty]}})
    assert resp.json()["llm"]["profiles"][0]["api_key_masked"] == "sk-****1234"

    # 传新密钥则覆盖
    profile_new = dict(profile_no_key, api_key="sk-new-key-9999")
    resp = client.put("/api/settings", json={"llm": {"profiles": [profile_new]}})
    assert resp.json()["llm"]["profiles"][0]["api_key_masked"] == "sk-****9999"


def test_settings_keyless_local_profile(client):
    """Ollama 本地渠道允许无密钥保存。"""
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
                    }
                ],
            }
        },
    )
    assert resp.status_code == 200
    item = resp.json()["llm"]["profiles"][0]
    assert item["has_api_key"] is False and item["api_key_masked"] == ""
    assert client.get("/api/llm/health").json()["status"] == "idle"


def test_daily_goal_dynamic_and_clamped(client, db):
    """每日目标动态读取：合法值生效，越界收敛到 15/720，非法回落 90。"""
    assert client.get("/api/home/summary").json()["daily_goal_mins"] == 90

    client.put("/api/settings", json={"focus": {"daily_goal_mins": 120}})
    assert client.get("/api/home/summary").json()["daily_goal_mins"] == 120
    month = client.get("/api/calendar/month", params={"year": 2026, "month": 11}).json()
    assert month["daily_goal_mins"] == 120

    db.set_setting("focus.daily_goal_mins", "999")
    assert client.get("/api/home/summary").json()["daily_goal_mins"] == 720

    db.set_setting("focus.daily_goal_mins", "5")
    assert client.get("/api/home/summary").json()["daily_goal_mins"] == 15

    db.set_setting("focus.daily_goal_mins", "abc")
    assert client.get("/api/home/summary").json()["daily_goal_mins"] == 90


# --------------------------------------------------------------------------------------
# 六、大模型健康灯与连通性测试（全 Mock，禁止真实联网）
# --------------------------------------------------------------------------------------

def _configure_profile(client, provider: str = "deepseek") -> None:
    client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "p1",
                "profiles": [
                    {
                        "id": "p1",
                        "name": "测试渠道",
                        "provider": provider,
                        "base_url": "https://api.example.com/v1",
                        "model": "test-model",
                        "api_key": "sk-unit-test-0001",
                    }
                ],
            }
        },
    )


def test_llm_health_four_states(client, monkeypatch):
    """健康灯四态：off → idle → on → bad。"""
    assert client.get("/api/llm/health").json()["status"] == "off"

    _configure_profile(client)
    idle = client.get("/api/llm/health").json()
    assert idle["status"] == "idle"
    assert idle["configured"] is True
    assert idle["active_profile_name"] == "测试渠道"
    assert idle["active_model"] == "test-model"
    assert idle["last_ok"] is None

    def _ok(_client, _model):
        return None

    monkeypatch.setattr(llm_service, "_ping", _ok)
    assert client.post("/api/llm/test", json={}).json()["ok"] is True
    on = client.get("/api/llm/health").json()
    assert on["status"] == "on" and on["last_ok"] is True
    assert on["last_ts"] and on["last_latency_ms"] is not None

    def _timeout(_client, _model):
        raise openai.APITimeoutError(request=httpx.Request("POST", "https://api.example.com/v1"))

    monkeypatch.setattr(llm_service, "_ping", _timeout)
    assert client.post("/api/llm/test", json={}).json()["ok"] is False
    bad = client.get("/api/llm/health").json()
    assert bad["status"] == "bad" and bad["last_ok"] is False
    assert bad["last_error_code"] == "timeout"


def test_llm_test_success_mocked(client, monkeypatch):
    """Mock 成功：返回 ok、耗时、中文成功文案。"""
    _configure_profile(client)
    monkeypatch.setattr(llm_service, "_ping", lambda _client, _model: None)

    resp = client.post("/api/llm/test", json={})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["model"] == "test-model"
    assert body["error_code"] == ""
    assert body["latency_ms"] >= 0
    _assert_chinese(body["message"])
    assert "连接成功" in body["message"]


def test_llm_test_timeout_degraded(client, monkeypatch):
    """Mock 超时：返回 200 + ok=false + 中文降级提示，并写心跳日志。"""
    _configure_profile(client)

    def _timeout(_client, _model):
        raise openai.APITimeoutError(request=httpx.Request("POST", "https://api.example.com/v1"))

    monkeypatch.setattr(llm_service, "_ping", _timeout)

    resp = client.post("/api/llm/test", json={})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert body["error_code"] == "timeout"
    _assert_chinese(body["message"])
    assert "超时" in body["message"]

    log = db_manager.get_last_llm_call()
    assert log is not None and log["ok"] is False and log["error_code"] == "timeout"


def test_llm_test_custom_override_without_stored_config(client, monkeypatch):
    """未配置时可用请求体临时参数测试（Mock），不依赖已存配置。"""
    monkeypatch.setattr(llm_service, "_ping", lambda _client, _model: None)
    resp = client.post(
        "/api/llm/test",
        json={
            "base_url": "https://api.example.com/v1",
            "api_key": "sk-adhoc-1234",
            "model": "adhoc-model",
            "provider": "openai",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert resp.json()["model"] == "adhoc-model"


def test_llm_test_records_real_usage_tokens(client, monkeypatch):
    """测速成功时把接口返回的真实 usage Token 写入 llm_call_log 并在中文消息中透明展示。"""
    _configure_profile(client)
    fake_resp = {
        "usage": {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14},
    }
    monkeypatch.setattr(llm_service, "_ping", lambda _client, _model: fake_resp)

    resp = client.post("/api/llm/test", json={})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert "14 Token" in body["message"]

    log = db_manager.get_last_llm_call()
    assert log is not None
    assert log["ok"] is True
    with db_manager.get_connection() as conn:
        row = conn.execute(
            "SELECT prompt_tokens, completion_tokens, total_tokens FROM llm_call_log ORDER BY id DESC LIMIT 1"
        ).fetchone()
    assert row is not None
    assert row["prompt_tokens"] == 9
    assert row["completion_tokens"] == 5
    assert row["total_tokens"] == 14


def test_llm_test_without_config_returns_chinese(client):
    """完全未配置时返回 ok=false + 中文提示（off 态），不联网。"""
    resp = client.post("/api/llm/test", json={})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False and body["error_code"] == "not_configured"
    _assert_chinese(body["message"])


# --------------------------------------------------------------------------------------
# 七、数据导出
# --------------------------------------------------------------------------------------

def test_export_excludes_plaintext_key(client):
    """导出包含专注记录，但不含明文 api_key。"""
    secret = "sk-export-secret-7777"
    client.put(
        "/api/settings",
        json={
            "ui": {"theme": "minimal-crisp"},
            "llm": {
                "active_profile_id": "p1",
                "profiles": [
                    {
                        "id": "p1",
                        "name": "导出测试",
                        "provider": "deepseek",
                        "base_url": "https://api.example.com/v1",
                        "model": "test-model",
                        "api_key": secret,
                    }
                ],
            },
        },
    )
    session_id = client.post("/api/focus/start", json={"planned_mins": 15}).json()["id"]
    client.post(f"/api/focus/{session_id}/end", json={"completed": True})

    resp = client.get("/api/data/export")
    assert resp.status_code == 200
    assert "attachment" in resp.headers["content-disposition"]
    assert secret not in resp.text

    body = resp.json()
    assert len(body["focus_sessions"]) == 1
    assert body["settings"]["ui"]["theme"] == "minimal-crisp"
    profile = body["settings"]["llm"]["profiles"][0]
    assert profile["has_api_key"] is True
    assert "api_key" not in profile and "api_key_masked" not in profile


# --------------------------------------------------------------------------------------
# 八、自定义学习大厅壁纸上传 / 动态读取 / 删除恢复（全隔离，不触碰真实 data/uploads）
# --------------------------------------------------------------------------------------

def test_hero_wallpaper_upload_get_replace_and_isolated(client, tmp_path, monkeypatch):
    """上传合法壁纸写入临时数据目录并可 GET 读取；二次上传自动清理旧壁纸且动态遵循 AI_STUDY_DATA_DIR。"""
    custom_data_dir = tmp_path / "wallpaper_data_dir"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    webp_bytes = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00fake-webp-data"
    resp = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": ("my_desk.webp", webp_bytes, "image/webp")},
    )
    assert resp.status_code == 200
    body = resp.json()
    first_url = body["url"]
    assert first_url.startswith("/uploads/hero_custom_") and first_url.endswith(".webp")
    assert body["ui"]["hero_bg_mode"] == "custom"
    assert body["ui"]["hero_custom_bg"] == first_url

    # 确认文件严格落在临时数据目录下，并通过 /uploads 动态读取成功且补齐 image/webp MIME
    uploads_dir = custom_data_dir / "uploads"
    first_file = uploads_dir / first_url.removeprefix("/uploads/")
    assert first_file.is_file()

    get_resp = client.get(first_url)
    assert get_resp.status_code == 200
    assert get_resp.content == webp_bytes
    assert get_resp.headers["content-type"].startswith("image/webp")

    # 再次上传 .png 壁纸，应替换并清理旧的 .webp 文件
    png_bytes = b"\x89PNG\r\n\x1a\nfake-png-content"
    resp2 = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": ("morning.PNG", png_bytes, "image/png")},
    )
    assert resp2.status_code == 200
    second_url = resp2.json()["url"]
    assert second_url.startswith("/uploads/hero_custom_") and second_url.endswith(".png")
    assert not first_file.exists()
    assert len(list(uploads_dir.glob("hero_custom_*"))) == 1

    get_resp2 = client.get(second_url)
    assert get_resp2.status_code == 200
    assert get_resp2.content == png_bytes
    assert get_resp2.headers["content-type"].startswith("image/png")
    assert client.get(first_url).status_code == 404


@pytest.mark.parametrize("filename", ["bad.gif", "script.svg", "notes.txt", "no_extension"])
def test_hero_wallpaper_rejects_invalid_extension(client, tmp_path, monkeypatch, filename):
    """非白名单扩展名返回 400 通俗中文提示，且不写入任何上传文件。"""
    custom_data_dir = tmp_path / "wallpaper_invalid_ext"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    resp = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": (filename, b"dummy-content", "application/octet-stream")},
    )
    assert resp.status_code == 400
    _assert_chinese(resp.json()["detail"])
    assert not (custom_data_dir / "uploads").exists()


def test_hero_wallpaper_rejects_oversized_file(client, tmp_path, monkeypatch):
    """超过 8MB 上限的图片返回 400 通俗中文提示，且不落盘。"""
    custom_data_dir = tmp_path / "wallpaper_oversize"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    oversized = b"\xff\xd8\xff" + b"0" * (8 * 1024 * 1024)
    resp = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": ("huge.jpg", oversized, "image/jpeg")},
    )
    assert resp.status_code == 400
    detail = resp.json()["detail"]
    _assert_chinese(detail)
    assert "8MB" in detail
    assert not (custom_data_dir / "uploads").exists()


def test_hero_wallpaper_delete_resets_to_auto_time(client, tmp_path, monkeypatch):
    """DELETE /api/theme/hero-wallpaper 清理自定义文件并恢复自动四时段插画模式。"""
    custom_data_dir = tmp_path / "wallpaper_delete"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    upload_resp = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": ("desk.jpeg", b"\xff\xd8\xff\xe0fake-jpeg", "image/jpeg")},
    )
    assert upload_resp.status_code == 200
    uploaded_url = upload_resp.json()["url"]
    assert client.get(uploaded_url).status_code == 200

    del_resp = client.delete("/api/theme/hero-wallpaper")
    assert del_resp.status_code == 200
    ui = del_resp.json()["ui"]
    assert ui["hero_bg_mode"] == "auto-time"
    assert ui["hero_custom_bg"] == ""

    # 持久化查询同步恢复，且物理文件已删除、GET 返回 404
    persisted = client.get("/api/settings").json()["ui"]
    assert persisted["hero_bg_mode"] == "auto-time"
    assert persisted["hero_custom_bg"] == ""
    assert list((custom_data_dir / "uploads").glob("hero_custom_*")) == []
    assert client.get(uploaded_url).status_code == 404

    # 路径穿越防护校验（使用 %2e%2e 避免客户端预折叠，验证服务端 _resolve_within 拦截）
    (custom_data_dir / "secret.txt").write_text("do-not-expose", encoding="utf-8")
    traversal_resp = client.get("/uploads/%2e%2e/secret.txt")
    assert traversal_resp.status_code == 404
    assert "do-not-expose" not in traversal_resp.text


# --------------------------------------------------------------------------------------
# 九、软件全局背景壁纸多图上传 / 切换 / 参数调节 / 单删与清空（全隔离，不影响大厅插画）
# --------------------------------------------------------------------------------------

def test_app_wallpapers_gallery_lifecycle_and_hero_isolation(client, tmp_path, monkeypatch):
    """全局壁纸支持多图上传、切换、透明度/虚化落库、单删自动顺延、安全防越界与清空，且与大厅插画互不干扰。"""
    custom_data_dir = tmp_path / "app_wallpaper_data_dir"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    # 1. 先传一张首页大厅插画，验证后续清空全局壁纸绝不误删它
    hero_resp = client.post(
        "/api/theme/hero-wallpaper",
        files={"file": ("hero.png", b"\x89PNG\r\n\x1a\nhero-data", "image/png")},
    )
    assert hero_resp.status_code == 200
    hero_url = hero_resp.json()["url"]

    # 2. 连续上传 2 张全局壁纸，均存入图库且最新上传自动激活
    r1 = client.post(
        "/api/theme/app-wallpapers",
        files={"file": ("bg1.webp", b"RIFF\x10\x00\x00\x00WEBPVP8 bg1", "image/webp")},
    )
    assert r1.status_code == 200
    url1 = r1.json()["url"]
    assert url1.startswith("/uploads/app_bg_") and url1.endswith(".webp")
    assert r1.json()["ui"]["app_bg_mode"] == "custom"
    assert r1.json()["ui"]["app_bg_image"] == url1
    assert r1.json()["ui"]["app_bg_gallery"] == [url1]

    r2 = client.post(
        "/api/theme/app-wallpapers",
        files={"file": ("bg2.jpg", b"\xff\xd8\xff\xe0bg2-jpeg", "image/jpeg")},
    )
    assert r2.status_code == 200
    url2 = r2.json()["url"]
    assert url2 != url1
    assert r2.json()["ui"]["app_bg_image"] == url2
    assert r2.json()["ui"]["app_bg_gallery"] == [url2, url1]
    assert client.get(url1).status_code == 200
    assert client.get(url2).status_code == 200

    # 3. 通过 PUT /api/settings 切换回第一张并调节透明度与虚化度
    upd = client.put(
        "/api/settings",
        json={
            "ui": {
                "app_bg_mode": "custom",
                "app_bg_image": url1,
                "app_bg_opacity": 42,
                "app_bg_blur": 8,
            }
        },
    )
    assert upd.status_code == 200
    ui = upd.json()["ui"]
    assert ui["app_bg_image"] == url1
    assert ui["app_bg_opacity"] == 42
    assert ui["app_bg_blur"] == 8

    # 4. 非法删除目标（试图删首页插画或畸形路径）被严格拒绝
    hero_name = hero_url.removeprefix("/uploads/")
    bad_del = client.delete(f"/api/theme/app-wallpapers/{hero_name}")
    assert bad_del.status_code == 400
    _assert_chinese(bad_del.json()["detail"])
    assert client.get(hero_url).status_code == 200

    # 5. 删除当前正在使用的第一张壁纸，应自动顺延激活第二张并删除物理文件
    name1 = url1.removeprefix("/uploads/")
    del1 = client.delete(f"/api/theme/app-wallpapers/{name1}")
    assert del1.status_code == 200
    ui_after_del1 = del1.json()["ui"]
    assert ui_after_del1["app_bg_mode"] == "custom"
    assert ui_after_del1["app_bg_image"] == url2
    assert ui_after_del1["app_bg_gallery"] == [url2]
    assert client.get(url1).status_code == 404

    # 6. 清空全部全局壁纸：切回 none 且保留首页大厅插画毫发无损
    clear_resp = client.delete("/api/theme/app-wallpapers")
    assert clear_resp.status_code == 200
    ui_cleared = clear_resp.json()["ui"]
    assert ui_cleared["app_bg_mode"] == "none"
    assert ui_cleared["app_bg_image"] == ""
    assert ui_cleared["app_bg_gallery"] == []
    assert client.get(url2).status_code == 404
    assert client.get(hero_url).status_code == 200


def test_app_wallpapers_rejects_over_limit_and_invalid_ext(client, tmp_path, monkeypatch):
    """全局壁纸库超过 12 张上限或扩展名非法时均返回中文 400。"""
    custom_data_dir = tmp_path / "app_wallpaper_limit"
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(custom_data_dir))

    bad_ext = client.post(
        "/api/theme/app-wallpapers",
        files={"file": ("anim.gif", b"GIF89a", "image/gif")},
    )
    assert bad_ext.status_code == 400
    _assert_chinese(bad_ext.json()["detail"])

    for idx in range(12):
        ok = client.post(
            "/api/theme/app-wallpapers",
            files={"file": (f"w{idx}.png", b"\x89PNG\r\n\x1a\nx", "image/png")},
        )
        assert ok.status_code == 200

    overflow = client.post(
        "/api/theme/app-wallpapers",
        files={"file": ("w13.png", b"\x89PNG\r\n\x1a\nx", "image/png")},
    )
    assert overflow.status_code == 400
    detail = overflow.json()["detail"]
    _assert_chinese(detail)
    assert "12" in detail
