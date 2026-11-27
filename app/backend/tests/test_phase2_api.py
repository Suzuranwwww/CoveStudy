"""Phase 2 REST 接口自动化测试（目标 / 行动项 / 今日顺延队列 / 收工小结 / 日历与首页联动 / 导出）。

全部用例复用 `conftest.py` 的 `isolated_db` 临时库夹具（红线 `T-05`），
绝不触碰真实 `app/data/ai_study.db` 与 `app/data/uploads/`。
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta

CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _assert_chinese(text: str) -> None:
    """断言提示文案包含中文，避免裸抛英文堆栈。"""
    assert text and CJK_RE.search(text), f"提示不是中文：{text!r}"


def _today() -> str:
    return date.today().isoformat()


def _shift(days: int) -> str:
    return (date.today() + timedelta(days=days)).isoformat()


def _new_goal(client, **overrides) -> dict:
    """通过接口新建一个学习目标，默认 30 天后截止。"""
    payload = {
        "title": "Python 数据分析实战",
        "description": "完成 Pandas 与可视化核心项目",
        "color": "#227ead",
        "target_date": _shift(30),
        "current_stage": "第 1 阶段 · 基础语法",
    }
    payload.update(overrides)
    resp = client.post("/api/goals", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _new_task(client, **overrides) -> dict:
    """通过接口新建一条行动项。"""
    payload = {"title": "跑通 Pandas 数据透视表练习", "est_mins": 25}
    payload.update(overrides)
    resp = client.post("/api/tasks", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _insert_session_with_task(task_id: int | None, actual_mins: int, day_offset: int = 0) -> int:
    """直接写库构造历史专注记录（模拟 Phase 1 已积累的真实数据）。"""
    started = datetime.now() - timedelta(days=day_offset, minutes=actual_mins or 1)
    ended = started + timedelta(minutes=actual_mins or 1)
    with _db().get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO focus_sessions (task_id, started_at, ended_at, planned_mins, actual_mins, completed)
            VALUES (?, ?, ?, ?, ?, 1)
            """,
            (
                task_id,
                started.strftime("%Y-%m-%d %H:%M:%S"),
                ended.strftime("%Y-%m-%d %H:%M:%S"),
                max(actual_mins, 5),
                actual_mins,
            ),
        )
        return int(cursor.lastrowid)


def _db():
    """延迟导入数据底座模块（保证 conftest 已把环境变量指向临时库）。"""
    from backend.core import db_manager

    return db_manager


# --------------------------------------------------------------------------------------
# 一、Phase 1 三表结构零改动守卫
# --------------------------------------------------------------------------------------

def test_phase1_tables_schema_untouched(client, db):
    """原有 3 张表结构 0 修改：列名与顺序与 Phase 1 完全一致。"""
    expected = {
        "focus_sessions": [
            "id",
            "task_id",
            "started_at",
            "ended_at",
            "planned_mins",
            "actual_mins",
            "completed",
        ],
        "app_settings": ["key", "value"],
        "llm_call_log": [
            "id",
            "ts",
            "feature",
            "model",
            "prompt_tokens",
            "completion_tokens",
            "total_tokens",
            "latency_ms",
            "ok",
            "error_code",
        ],
    }
    with db.get_connection() as conn:
        for table, columns in expected.items():
            info = conn.execute(f"PRAGMA table_info({table})").fetchall()
            assert [row["name"] for row in info] == columns, table
        index_names = {
            row["name"]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'").fetchall()
        }
    for name in (
        "idx_goals_status_date",
        "idx_tasks_goal_status",
        "idx_reflections_date",
        "idx_reflections_goal",
    ):
        assert name in index_names


# --------------------------------------------------------------------------------------
# 二、学习目标 CRUD 与聚合
# --------------------------------------------------------------------------------------

def test_goal_crud_and_aggregates(client, db):
    """目标新建 / 列表 / 局部更新 / 删除，以及任务进度与累计专注聚合。"""
    goal = _new_goal(client)
    assert goal["status"] == "active"
    assert goal["days_left"] == 30
    assert goal["total_tasks"] == 0 and goal["completed_tasks"] == 0
    assert goal["total_focus_mins"] == 0
    assert goal["created_at"] == goal["updated_at"]

    listed = client.get("/api/goals").json()
    assert [item["id"] for item in listed] == [goal["id"]]

    task_a = _new_task(client, goal_id=goal["id"], title="任务 A")
    task_b = _new_task(client, goal_id=goal["id"], title="任务 B")
    client.put(f"/api/tasks/{task_b['id']}", json={"status": "done"})
    _insert_session_with_task(task_a["id"], 30)
    _insert_session_with_task(task_a["id"], 15)

    detail = client.get("/api/goals").json()[0]
    assert detail["total_tasks"] == 2 and detail["completed_tasks"] == 1
    assert detail["total_focus_mins"] == 45  # 只统计关联到该目标任务的专注

    # 自由专注（task_id 为空）不计入任何目标
    _insert_session_with_task(None, 60)
    assert client.get("/api/goals").json()[0]["total_focus_mins"] == 45

    updated = client.put(
        f"/api/goals/{goal['id']}",
        json={"title": "Python 数据分析实战（进阶）", "current_stage": "第 2 阶段 · 数据清洗"},
    ).json()
    assert updated["title"] == "Python 数据分析实战（进阶）"
    assert updated["current_stage"] == "第 2 阶段 · 数据清洗"
    assert updated["target_date"] == _shift(30)

    # 传空串清空截止日 → days_left 变 null
    cleared = client.put(f"/api/goals/{goal['id']}", json={"target_date": ""}).json()
    assert cleared["target_date"] is None and cleared["days_left"] is None

    assert client.put("/api/goals/999999", json={"title": "不存在"}).status_code == 404
    assert client.delete(f"/api/goals/{goal['id']}").json() == {"deleted": True, "id": goal["id"]}
    assert client.get("/api/goals").json() == []
    assert client.delete(f"/api/goals/{goal['id']}").status_code == 404


def test_goal_days_left_allows_past_and_filters_status(client):
    """days_left 允许 0/负数；status 过滤与 all 取值生效。"""
    overdue = _new_goal(client, title="已过期目标", target_date=_shift(-3))
    assert overdue["days_left"] == -3

    done = _new_goal(client, title="已完成目标", target_date=_today())
    client.put(f"/api/goals/{done['id']}", json={"status": "completed"})

    active_ids = {item["id"] for item in client.get("/api/goals").json()}
    assert active_ids == {overdue["id"]}
    completed_ids = {item["id"] for item in client.get("/api/goals", params={"status": "completed"}).json()}
    assert completed_ids == {done["id"]}
    assert len(client.get("/api/goals", params={"status": "all"}).json()) == 2


def test_goal_validation_returns_chinese_422(client):
    """标题为空、色值非法、日期格式非法均返回 422 中文提示。"""
    assert client.post("/api/goals", json={"title": ""}).status_code == 422
    assert client.post("/api/goals", json={"title": "x" * 81}).status_code == 422

    resp = client.post("/api/goals", json={"title": "配色非法", "color": "red"})
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])

    resp = client.post("/api/goals", json={"title": "日期非法", "target_date": "2026-13-01"})
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])
    assert client.get("/api/goals").json() == []


# --------------------------------------------------------------------------------------
# 三、行动项 CRUD、批量落盘与完成态
# --------------------------------------------------------------------------------------

def test_task_single_create_and_toggle_completed(client):
    """单条新建、完成态自动写 completed_at、回退清空 completed_at。"""
    goal = _new_goal(client)
    task = _new_task(client, goal_id=goal["id"], planned_date=_today(), stage_label="第 1 周 · 基础")
    assert task["status"] == "todo" and task["completed_at"] is None
    assert task["goal_title"] == goal["title"] and task["goal_color"] == goal["color"]
    assert task["rolled_over"] is False

    done = client.put(f"/api/tasks/{task['id']}", json={"status": "done"}).json()
    assert done["status"] == "done" and done["completed_at"]

    back = client.put(f"/api/tasks/{task['id']}", json={"status": "todo"}).json()
    assert back["status"] == "todo" and back["completed_at"] is None

    cleared = client.put(f"/api/tasks/{task['id']}", json={"planned_date": ""}).json()
    assert cleared["planned_date"] is None


def test_task_validation_and_missing_goal(client):
    """目标不存在返回 404 中文；预估时长越界 / 日期非法 / 任务不存在返回中文提示。"""
    resp = client.post("/api/tasks", json={"title": "孤儿任务", "goal_id": 999999})
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])

    assert client.post("/api/tasks", json={"title": "时长越界", "est_mins": 3}).status_code == 422
    assert client.post("/api/tasks", json={"title": "时长越界", "est_mins": 241}).status_code == 422

    resp = client.post("/api/tasks", json={"title": "日期非法", "planned_date": "2026-02-30"})
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])

    resp = client.put("/api/tasks/999999", json={"title": "不存在"})
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])
    assert client.delete("/api/tasks/999999").status_code == 404


def test_task_batch_atomic_write(client, db):
    """批量落盘保持顺序、写入同一目标；目标不存在时整批回滚（零残留）。"""
    goal = _new_goal(client)
    payload = {
        "goal_id": goal["id"],
        "tasks": [
            {"title": "第 1 天：环境与语法", "stage_label": "第 1 周 · 基础", "est_mins": 30},
            {"title": "第 2 天：Pandas 入门", "stage_label": "第 1 周 · 基础", "planned_date": _today()},
            {"title": "第 3 天：可视化", "stage_label": "第 1 周 · 基础", "est_mins": 45},
        ],
    }
    created = client.post("/api/tasks/batch", json=payload)
    assert created.status_code == 200
    items = created.json()
    assert [item["title"] for item in items] == [task["title"] for task in payload["tasks"]]
    assert all(item["goal_id"] == goal["id"] for item in items)
    assert [item["est_mins"] for item in items] == [30, 25, 45]
    assert len(client.get("/api/tasks", params={"goal_id": goal["id"]}).json()) == 3

    # 目标不存在 → 404 且一条都不写
    bad = client.post("/api/tasks/batch", json={"goal_id": 999999, "tasks": [{"title": "不该落盘"}]})
    assert bad.status_code == 404
    _assert_chinese(bad.json()["detail"])
    assert len(db.list_tasks()) == 3

    # 空列表 → 422
    assert client.post("/api/tasks/batch", json={"tasks": []}).status_code == 422
    assert client.post("/api/tasks/batch", json={"tasks": [{"title": "x"}] * 51}).status_code == 422


def test_task_list_filters(client):
    """goal_id 与 status 过滤生效，独立任务 goal_id 为空且 rolled_over 正确。"""
    goal = _new_goal(client)
    task = _new_task(client, goal_id=goal["id"], title="目标任务")
    independent = _new_task(client, title="独立微任务", planned_date=_shift(-2))
    client.put(f"/api/tasks/{task['id']}", json={"status": "done"})

    assert {item["id"] for item in client.get("/api/tasks", params={"goal_id": goal["id"]}).json()} == {task["id"]}
    todo_items = client.get("/api/tasks", params={"status": "todo"}).json()
    assert [item["id"] for item in todo_items] == [independent["id"]]
    assert todo_items[0]["goal_id"] is None and todo_items[0]["goal_title"] == ""
    assert todo_items[0]["rolled_over"] is True
    assert len(client.get("/api/tasks", params={"status": "done"}).json()) == 1


# --------------------------------------------------------------------------------------
# 四、今日限流队列与温和顺延
# --------------------------------------------------------------------------------------

def test_today_queue_priority_and_rollover(client, db):
    """今日计划 → 过往计划日温和顺延 → 无日期微任务；未来任务与归档目标不入选。"""
    goal_a = _new_goal(client, title="目标 A")
    goal_b = _new_goal(client, title="目标 B")
    client.put(f"/api/goals/{goal_b['id']}", json={"sort_order": 1})
    archived = _new_goal(client, title="归档目标")
    client.put(f"/api/goals/{archived['id']}", json={"status": "archived"})

    today_1 = db.create_task("今日第一件", goal_id=goal_a["id"], planned_date=_today(), sort_order=0)
    today_2 = db.create_task("今日第二件", goal_id=goal_a["id"], planned_date=_today(), sort_order=1)
    over_3 = db.create_task("顺延三天", goal_id=goal_b["id"], planned_date=_shift(-3))
    over_5 = db.create_task("顺延五天", goal_id=goal_b["id"], planned_date=_shift(-5))
    no_date_a = db.create_task("无日期 A", goal_id=goal_a["id"])
    no_date_b = db.create_task("无日期 B", goal_id=goal_b["id"])
    db.create_task("未来任务", goal_id=goal_a["id"], planned_date=_shift(2))
    db.create_task("归档目标任务", goal_id=archived["id"], planned_date=_today())
    done_task = db.create_task("今日已完成", goal_id=goal_a["id"], planned_date=_today())
    client.put(f"/api/tasks/{done_task}", json={"status": "done"})

    body = client.get("/api/tasks/today").json()
    assert body["date"] == _today() and body["limit"] == 3
    assert [item["id"] for item in body["items"]] == [today_1, today_2, over_3]
    assert body["done_today_count"] == 1
    assert body["pending_total_count"] == 7  # 今日 2 + 顺延 2 + 无日期 2 + 未来 1（归档目标不计）

    flags = {item["id"]: item["rolled_over"] for item in body["items"]}
    assert flags[today_1] is False and flags[today_2] is False and flags[over_3] is True

    # 扩大到 10 条：顺延项按计划日倒序，其次按目标 sort_order 排无日期任务
    full = client.get("/api/tasks/today", params={"limit": 10}).json()
    assert [item["id"] for item in full["items"]] == [
        today_1,
        today_2,
        over_3,
        over_5,
        no_date_a,
        no_date_b,
    ]
    assert full["pending_total_count"] == 7


def test_today_queue_isolation_and_bounds(client, db):
    """空库返回空队列；limit 越界返回 422 中文提示。"""
    empty = client.get("/api/tasks/today").json()
    assert empty == {
        "date": _today(),
        "limit": 3,
        "items": [],
        "done_today_count": 0,
        "pending_total_count": 0,
    }
    for value in (0, 11):
        resp = client.get("/api/tasks/today", params={"limit": value})
        assert resp.status_code == 422
        _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 五、删除保护：历史专注与认知卡 100% 留存
# --------------------------------------------------------------------------------------

def test_delete_task_keeps_focus_history_and_reflection(client, db):
    """删除任务只把 focus_sessions.task_id / study_reflections.task_id 置空，绝不删历史。"""
    goal = _new_goal(client)
    task = _new_task(client, goal_id=goal["id"], title="会被删除的任务")
    session_id = _insert_session_with_task(task["id"], 42)
    reflection = client.post(
        "/api/reflections",
        json={
            "task_id": task["id"],
            "user_note": "搞懂了 groupby 和 pivot_table 的区别",
            "knowledge_card": "pivot_table 遇重复键默认 mean 聚合",
            "mastery_level": 2,
        },
    ).json()
    assert reflection["goal_id"] == goal["id"]  # 仅传 task_id 时自动补全目标

    assert client.delete(f"/api/tasks/{task['id']}").json() == {"deleted": True, "id": task["id"]}
    assert client.get("/api/tasks", params={"goal_id": goal["id"]}).json() == []

    with db.get_connection() as conn:
        session_row = conn.execute("SELECT * FROM focus_sessions WHERE id = ?", (session_id,)).fetchone()
        reflection_row = conn.execute(
            "SELECT * FROM study_reflections WHERE id = ?", (reflection["id"],)
        ).fetchone()

    assert session_row is not None
    assert session_row["task_id"] is None and session_row["actual_mins"] == 42
    assert reflection_row is not None
    assert reflection_row["task_id"] is None and reflection_row["goal_id"] == goal["id"]
    assert reflection_row["knowledge_card"] == "pivot_table 遇重复键默认 mean 聚合"

    kept = client.get("/api/reflections", params={"goal_id": goal["id"]}).json()
    assert len(kept) == 1 and kept[0]["task_id"] is None


def test_delete_goal_keeps_history(client, db):
    """删除目标：下属任务被清理，专注记录与认知卡完整留存且外键置空。"""
    goal = _new_goal(client)
    other_goal = _new_goal(client, title="另一个目标")
    task_a = _new_task(client, goal_id=goal["id"], title="目标内任务 A")
    task_b = _new_task(client, goal_id=goal["id"], title="目标内任务 B")
    keep_task = _new_task(client, goal_id=other_goal["id"], title="其他目标任务")

    session_a = _insert_session_with_task(task_a["id"], 25)
    session_keep = _insert_session_with_task(keep_task["id"], 50)
    reflection = client.post(
        "/api/reflections",
        json={"goal_id": goal["id"], "task_id": task_a["id"], "user_note": "目标内小结"},
    ).json()

    assert client.delete(f"/api/goals/{goal['id']}").status_code == 200

    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM goal_tasks WHERE goal_id = ?", (goal["id"],)).fetchone()[0] == 0
        rows = {
            row["id"]: row
            for row in conn.execute("SELECT * FROM focus_sessions ORDER BY id").fetchall()
        }
        reflection_row = conn.execute(
            "SELECT * FROM study_reflections WHERE id = ?", (reflection["id"],)
        ).fetchone()

    assert set(rows) == {session_a, session_keep}
    assert rows[session_a]["task_id"] is None and rows[session_a]["actual_mins"] == 25
    assert rows[session_keep]["task_id"] == keep_task["id"] and rows[session_keep]["actual_mins"] == 50
    assert reflection_row is not None
    assert reflection_row["goal_id"] is None and reflection_row["task_id"] is None
    assert reflection_row["user_note"] == "目标内小结"

    # 另一个目标与其任务不受影响
    assert [item["id"] for item in client.get("/api/tasks", params={"goal_id": other_goal["id"]}).json()] == [
        keep_task["id"]
    ]
    assert other_goal["id"] in {item["id"] for item in client.get("/api/goals").json()}


# --------------------------------------------------------------------------------------
# 六、收工小结与认知卡
# --------------------------------------------------------------------------------------

def test_reflection_crud_and_ai_questions_roundtrip(client):
    """小结读写：默认今天、问答 JSON 强类型往返、目标/任务标题回填、局部更新与删除。"""
    goal = _new_goal(client)
    task = _new_task(client, goal_id=goal["id"], title="透视表练习")
    qa = [
        {
            "question": "同一天同分类多条记录，pivot_table 默认怎么处理？",
            "user_answer": "取平均值 mean",
            "feedback": "回答准确，业务常需显式 aggfunc='sum'。",
        }
    ]
    created = client.post(
        "/api/reflections",
        json={
            "task_id": task["id"],
            "user_note": "多层索引还容易混。",
            "ai_questions": qa,
            "knowledge_card": "groupby 是分组聚合流水线。",
            "mastery_level": 2,
        },
    ).json()
    assert created["date"] == _today()
    assert created["goal_id"] == goal["id"]
    assert created["goal_title"] == goal["title"] and created["task_title"] == task["title"]
    assert created["ai_questions"] == qa
    assert created["mastery_level"] == 2

    listed = client.get("/api/reflections", params={"goal_id": goal["id"], "date": _today()}).json()
    assert [item["id"] for item in listed] == [created["id"]]

    updated = client.put(
        f"/api/reflections/{created['id']}",
        json={
            "knowledge_card": "pivot_table 本质是二维透视表。",
            "mastery_level": 3,
            "ai_questions": qa + [{"question": "追问", "user_answer": "", "feedback": ""}],
        },
    ).json()
    assert updated["knowledge_card"] == "pivot_table 本质是二维透视表。"
    assert updated["mastery_level"] == 3 and len(updated["ai_questions"]) == 2
    assert updated["created_at"] == created["created_at"]

    assert client.delete(f"/api/reflections/{created['id']}").json() == {"deleted": True, "id": created["id"]}
    assert client.get("/api/reflections").json() == []
    assert client.delete(f"/api/reflections/{created['id']}").status_code == 404
    assert client.put(f"/api/reflections/{created['id']}", json={"user_note": "x"}).status_code == 404


def test_reflection_validation(client):
    """任务不存在 404 中文；掌握度越界、日期非法、超长心得返回 422。"""
    resp = client.post("/api/reflections", json={"task_id": 999999, "user_note": "孤儿小结"})
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])

    assert client.post("/api/reflections", json={"user_note": "越界", "mastery_level": 4}).status_code == 422
    resp = client.post("/api/reflections", json={"user_note": "日期非法", "date": "2026-02-30"})
    assert resp.status_code == 422
    _assert_chinese(resp.json()["detail"])
    assert client.post("/api/reflections", json={"user_note": "x" * 2001}).status_code == 422
    assert client.get("/api/reflections").json() == []


# --------------------------------------------------------------------------------------
# 七、首页与日历联动
# --------------------------------------------------------------------------------------

def test_home_summary_phase2_fields(client):
    """首页追加 next_milestone / today_tasks / resume_hint，且 Phase 1 字段不变。"""
    goal = _new_goal(client, title="数据分析实战", target_date=_shift(10))
    first = _new_task(client, goal_id=goal["id"], title="今日第一件", planned_date=_today(), est_mins=30)
    _new_task(client, goal_id=goal["id"], title="今日第二件", planned_date=_today())

    body = client.get("/api/home/summary").json()
    assert body["streak_days"] == 0 and body["daily_goal_mins"] == 90
    assert body["next_milestone"] == {
        "id": goal["id"],
        "title": "数据分析实战",
        "target_date": _shift(10),
        "days_left": 10,
        "color": goal["color"],
        "current_stage": goal["current_stage"],
    }
    assert [item["id"] for item in body["today_tasks"]] == [
        first["id"],
        body["today_tasks"][1]["id"],
    ]
    assert body["resume_hint"] == {
        "task_id": first["id"],
        "task_title": "今日第一件",
        "goal_id": goal["id"],
        "goal_title": "数据分析实战",
        "est_mins": 30,
    }

    # 没有截止日但有活跃目标时，仍返回排序第一的活跃目标且 days_left 为 null
    client.put(f"/api/goals/{goal['id']}", json={"target_date": ""})
    milestone = client.get("/api/home/summary").json()["next_milestone"]
    assert milestone["id"] == goal["id"]
    assert milestone["target_date"] is None and milestone["days_left"] is None


def test_calendar_month_milestones_and_reflection_count(client):
    """月历 42 格真实点亮活跃目标截止日，并统计每格认知卡条数（归档目标不点亮）。"""
    today = date.today()
    active = _new_goal(client, title="今日截止目标", target_date=today.isoformat())
    archived = _new_goal(client, title="归档截止目标", target_date=today.isoformat())
    client.put(f"/api/goals/{archived['id']}", json={"status": "archived"})
    _new_goal(client, title="远未来目标", target_date=_shift(200))

    for note in ("第一条心得", "第二条心得"):
        client.post("/api/reflections", json={"goal_id": active["id"], "user_note": note})

    body = client.get(
        "/api/calendar/month", params={"year": today.year, "month": today.month}
    ).json()
    assert len(body["days"]) == 42
    cell = next(item for item in body["days"] if item["date"] == today.isoformat())
    assert cell["milestones"] == [
        {"id": active["id"], "title": "今日截止目标", "color": active["color"]}
    ]
    assert cell["reflection_count"] == 2
    assert all(item["reflection_count"] == 0 for item in body["days"] if item["date"] != today.isoformat())
    assert all(item["milestones"] == [] for item in body["days"] if item["date"] != today.isoformat())


def test_calendar_day_time_machine(client, db):
    """单日明细补齐 task_title / goal_title，并返回当日认知卡与里程碑。"""
    goal = _new_goal(client, title="时光机目标", target_date=_today())
    task = _new_task(client, goal_id=goal["id"], title="时光机任务")
    session_id = client.post("/api/focus/start", json={"planned_mins": 25, "task_id": task["id"]}).json()["id"]
    client.post(f"/api/focus/{session_id}/end", json={"completed": True})
    free_session = client.post("/api/focus/start", json={"planned_mins": 15}).json()["id"]
    client.post(f"/api/focus/{free_session}/end", json={"completed": False})
    reflection = client.post(
        "/api/reflections",
        json={"session_id": session_id, "task_id": task["id"], "user_note": "时光机心得"},
    ).json()

    body = client.get(f"/api/calendar/day/{_today()}").json()
    sessions = {item["id"]: item for item in body["sessions"]}
    assert sessions[session_id]["task_title"] == "时光机任务"
    assert sessions[session_id]["goal_title"] == "时光机目标"
    assert sessions[free_session]["task_title"] == "" and sessions[free_session]["goal_title"] == ""
    assert body["total_focus_mins"] == sum(item["actual_mins"] for item in body["sessions"])
    assert [item["id"] for item in body["reflections"]] == [reflection["id"]]
    assert body["reflections"][0]["user_note"] == "时光机心得"
    assert body["milestones"] == [{"id": goal["id"], "title": "时光机目标", "color": goal["color"]}]

    # 历史专注记录与小结始终留在当天，不受目标/任务状态影响
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM focus_sessions").fetchone()[0] == 2


# --------------------------------------------------------------------------------------
# 八、数据导出
# --------------------------------------------------------------------------------------

def test_export_includes_phase2_tables_without_plaintext_key(client):
    """导出包含三张新表全部数据，且依旧不含明文 api_key。"""
    secret = "sk-phase2-export-secret-8888"
    client.put(
        "/api/settings",
        json={
            "llm": {
                "active_profile_id": "p1",
                "profiles": [
                    {
                        "id": "p1",
                        "name": "导出渠道",
                        "provider": "deepseek",
                        "base_url": "https://api.example.com/v1",
                        "model": "test-model",
                        "api_key": secret,
                    }
                ],
            }
        },
    )
    goal = _new_goal(client)
    task = _new_task(client, goal_id=goal["id"], title="导出任务")
    client.post(
        "/api/reflections",
        json={
            "task_id": task["id"],
            "user_note": "导出心得",
            "ai_questions": [{"question": "问", "user_answer": "答", "feedback": "评"}],
            "knowledge_card": "导出认知卡",
            "mastery_level": 2,
        },
    )

    resp = client.get("/api/data/export")
    assert resp.status_code == 200
    assert secret not in resp.text

    body = resp.json()
    assert len(body["study_goals"]) == 1 and body["study_goals"][0]["id"] == goal["id"]
    assert len(body["goal_tasks"]) == 1 and body["goal_tasks"][0]["id"] == task["id"]
    assert len(body["study_reflections"]) == 1
    reflection = body["study_reflections"][0]
    assert reflection["user_note"] == "导出心得"
    assert reflection["ai_questions"] == [{"question": "问", "user_answer": "答", "feedback": "评"}]
    assert reflection["knowledge_card"] == "导出认知卡"
    assert "api_key" not in body["settings"]["llm"]["profiles"][0]
