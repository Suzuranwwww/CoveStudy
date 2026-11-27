"""AI Study Core —— SQLite 本地数据底座（Phase 1 + Phase 2 L3）。

职责：
1. 连接与事务治理：短连接、WAL、`busy_timeout`、写事务 `BEGIN IMMEDIATE`（红线 `T-05`）；
2. 专注会话：开始 / 结束 / 反算真实分钟（`ceil(秒/60)`，红线 `T-06`）、当日明细、未结束会话续接；
3. 统计聚合：连续专注天数、区间每日汇总、首页汇总；
4. 配置与模型心跳：`app_settings`、`llm_call_log`；
5. Phase 2 学习闭环（L3 新增 3 表，原 3 表结构 0 修改）：学习目标、极简行动项（含今日限流队列与温和顺延）、
   收工小结与认知卡，并集中实现「删除只置空外键、绝不删历史」的数据保护铁律；
6. Phase 2 · V1.6「专 Skill 专办」（L3 再新增 2 表）：`ai_skills` 本地技能库与
   `goal_skill_bindings` 目标绑定表，单目标最多同时激活 `MAX_ACTIVE_SKILLS_PER_GOAL` 个 Skill；
7. Phase 3 · 学习舱（L3 再新增 2 表）：`study_resources` 本地视频/PDF/网页资料库与
   `resource_notes` 时间戳/页码笔记，删除目标只解绑不删资料，删除资料绝不删磁盘原文件。

测试隔离（红线 `T-05`）：数据库路径**每次调用动态读取**环境变量 `AI_STUDY_DB_PATH`，
路径变化时自动重新建表，`pytest` 切换临时库 100% 隔离，绝不触碰真实 `data/ai_study.db`。
"""

from __future__ import annotations

import json
import logging
import math
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Iterator

# --------------------------------------------------------------------------------------
# 一、路径与常量
# --------------------------------------------------------------------------------------

# backend/core/db_manager.py -> parents[2] 即 02_AI_Copilot_App/（红线：绝不能指向 backend/）
APP_DIR = Path(__file__).resolve().parents[2]
PROJECT_ROOT = APP_DIR.parent
_DEFAULT_DATA_DIR = APP_DIR / "data"
_DEFAULT_DB_PATH = _DEFAULT_DATA_DIR / "ai_study.db"

DATE_FMT = "%Y-%m-%d"
DATETIME_FMT = "%Y-%m-%d %H:%M:%S"

DEFAULT_DAILY_FOCUS_GOAL_MINS = 90
MIN_DAILY_FOCUS_GOAL_MINS = 15
MAX_DAILY_FOCUS_GOAL_MINS = 720
DEFAULT_FOCUS_PLANNED_MINS = 45

SQL_TIMEOUT_SECONDS = 15.0
BUSY_TIMEOUT_MS = 8000

logger = logging.getLogger("ai_study.db")
if not logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("[%(asctime)s] %(levelname)s %(name)s: %(message)s"))
    logger.addHandler(_handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False

_INIT_LOCK = threading.RLock()
# 已建表完成的数据库路径集合（支持运行期切换临时库）
_READY_PATHS: set[str] = set()


# --------------------------------------------------------------------------------------
# 二、建表 SQL（保持原 3 表结构，历史数据 100% 兼容）
# --------------------------------------------------------------------------------------

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS focus_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    planned_mins INTEGER NOT NULL DEFAULT 90,
    actual_mins INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS llm_call_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    feature TEXT NOT NULL DEFAULT 'chat',
    model TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    ok INTEGER NOT NULL DEFAULT 1,
    error_code TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS study_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#227ead',
    target_date TEXT,
    current_stage TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goal_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER,
    title TEXT NOT NULL,
    stage_label TEXT NOT NULL DEFAULT '',
    planned_date TEXT,
    est_mins INTEGER NOT NULL DEFAULT 25,
    status TEXT NOT NULL DEFAULT 'todo',
    completed_at TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS study_reflections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,
    goal_id INTEGER,
    task_id INTEGER,
    date TEXT NOT NULL,
    user_note TEXT NOT NULL DEFAULT '',
    ai_questions_json TEXT NOT NULL DEFAULT '[]',
    knowledge_card TEXT NOT NULL DEFAULT '',
    mastery_level INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_skills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'manual',
    source_ref TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goal_skill_bindings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER NOT NULL,
    skill_id INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE(goal_id, skill_id)
);

CREATE TABLE IF NOT EXISTS study_resources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id INTEGER,
    resource_type TEXT NOT NULL,
    title TEXT NOT NULL,
    source_path TEXT NOT NULL,
    subtitle_path TEXT NOT NULL DEFAULT '',
    progress_value REAL NOT NULL DEFAULT 0,
    total_value REAL NOT NULL DEFAULT 0,
    purify_css TEXT NOT NULL DEFAULT '',
    last_opened_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource_id INTEGER NOT NULL,
    goal_id INTEGER,
    anchor_type TEXT NOT NULL DEFAULT 'time',
    anchor_value REAL NOT NULL DEFAULT 0,
    anchor_label TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    quote_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_focus_started ON focus_sessions (started_at);
CREATE INDEX IF NOT EXISTS idx_llm_call_ts ON llm_call_log (ts);
CREATE INDEX IF NOT EXISTS idx_goals_status_date ON study_goals (status, target_date);
CREATE INDEX IF NOT EXISTS idx_tasks_goal_status ON goal_tasks (goal_id, status, planned_date);
CREATE INDEX IF NOT EXISTS idx_reflections_date ON study_reflections (date);
CREATE INDEX IF NOT EXISTS idx_reflections_goal ON study_reflections (goal_id);
CREATE INDEX IF NOT EXISTS idx_goal_skills_goal ON goal_skill_bindings (goal_id, enabled);
CREATE INDEX IF NOT EXISTS idx_goal_skills_skill ON goal_skill_bindings (skill_id);
CREATE INDEX IF NOT EXISTS idx_resources_type_opened ON study_resources (resource_type, last_opened_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_resources_goal ON study_resources (goal_id);
CREATE INDEX IF NOT EXISTS idx_resource_notes_res ON resource_notes (resource_id, anchor_value ASC, id ASC);
"""


# --------------------------------------------------------------------------------------
# 三、路径解析（动态、可被测试环境变量覆盖）
# --------------------------------------------------------------------------------------

def get_db_path() -> Path:
    """动态解析当前数据库文件路径。

    优先级：`AI_STUDY_DB_PATH` > `AI_STUDY_DATA_DIR/ai_study.db` > 应用 `data/ai_study.db`。
    """
    raw_db = os.environ.get("AI_STUDY_DB_PATH", "").strip()
    if raw_db:
        return Path(raw_db).expanduser()
    raw_dir = os.environ.get("AI_STUDY_DATA_DIR", "").strip()
    if raw_dir:
        return Path(raw_dir).expanduser() / "ai_study.db"
    return _DEFAULT_DB_PATH


def get_data_dir() -> Path:
    """动态解析当前数据目录（上传、皮肤、节假日缓存均以此为准）。"""
    raw_dir = os.environ.get("AI_STUDY_DATA_DIR", "").strip()
    if raw_dir:
        return Path(raw_dir).expanduser()
    return get_db_path().parent


# --------------------------------------------------------------------------------------
# 四、建表与连接
# --------------------------------------------------------------------------------------

def ensure_schema(db_path: Path | None = None) -> None:
    """确保目标数据库的目录、全部核心表与索引存在，并开启 WAL 与 busy_timeout（幂等）。"""
    path = db_path or get_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=SQL_TIMEOUT_SECONDS, isolation_level=None)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
        conn.executescript(SCHEMA_SQL)
        conn.executescript(INDEX_SQL)
    finally:
        conn.close()


def _ensure_schema_ready() -> Path:
    """按当前动态路径确保建表只执行一次；路径变化时自动对新建库重建。"""
    path = get_db_path()
    key = str(path)
    if key in _READY_PATHS:
        return path
    with _INIT_LOCK:
        if key not in _READY_PATHS:
            ensure_schema(path)
            _READY_PATHS.add(key)
    return path


def init_db() -> dict[str, Any]:
    """应用启动初始化入口（幂等），返回数据库状态摘要。"""
    path = _ensure_schema_ready()
    with get_connection() as conn:
        focus_count = _to_int(conn.execute("SELECT COUNT(*) FROM focus_sessions").fetchone()[0])
    logger.info("数据库就绪：%s（历史专注记录 %d 条）", path, focus_count)
    return {
        "db_path": str(path),
        "focus_sessions_count": focus_count,
        "initialized_at": _now_str(),
    }


def ping() -> bool:
    """轻量探活：能读出 3 张核心表即视为数据库就绪。"""
    try:
        with get_connection() as conn:
            conn.execute("SELECT COUNT(*) FROM focus_sessions").fetchone()
            conn.execute("SELECT COUNT(*) FROM app_settings").fetchone()
            conn.execute("SELECT COUNT(*) FROM llm_call_log").fetchone()
        return True
    except sqlite3.Error as exc:
        logger.warning("数据库探活失败：%s", exc)
        return False


@contextmanager
def get_connection(write: bool = False) -> Iterator[sqlite3.Connection]:
    """获取短生命周期 SQLite 连接；写事务显式使用 ``BEGIN IMMEDIATE`` 防止并发锁死。"""
    path = _ensure_schema_ready()
    conn = sqlite3.connect(str(path), timeout=SQL_TIMEOUT_SECONDS, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
        if write:
            conn.execute("BEGIN IMMEDIATE")
        yield conn
        if write:
            conn.execute("COMMIT")
    except BaseException:
        if write:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
        raise
    finally:
        conn.close()


# --------------------------------------------------------------------------------------
# 五、通用小工具
# --------------------------------------------------------------------------------------

def _now_str() -> str:
    """当前本地时间字符串（YYYY-MM-DD HH:MM:SS）。"""
    return datetime.now().strftime(DATETIME_FMT)


def _to_int(value: Any, default: int = 0) -> int:
    """宽松转整数，失败返回默认值。"""
    try:
        return int(value) if value is not None else default
    except (TypeError, ValueError):
        return default


def _clean_text(value: Any, default: str = "") -> str:
    """去空白转文本，空值返回默认值。"""
    if value is None:
        return default
    text = str(value).strip()
    return text if text else default


def _parse_date(value: Any) -> date | None:
    """解析日期字符串（取前 10 位），失败返回 None。"""
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if isinstance(value, datetime):
        return value.date()
    try:
        return datetime.strptime(str(value).strip()[:10], DATE_FMT).date()
    except (TypeError, ValueError):
        return None


def _parse_datetime(value: Any) -> datetime | None:
    """解析本地时间字符串（YYYY-MM-DD HH:MM:SS），失败返回 None。"""
    if not value:
        return None
    try:
        return datetime.strptime(str(value)[:19], DATETIME_FMT)
    except (TypeError, ValueError):
        return None


def _day_bounds(day: str | date) -> tuple[str, str]:
    """返回某天的左闭右开时间戳区间 [00:00:00, 次日 00:00:00)。"""
    target = _parse_date(day) or date.today()
    return f"{target.isoformat()} 00:00:00", f"{(target + timedelta(days=1)).isoformat()} 00:00:00"


def _row_to_session(row: sqlite3.Row) -> dict[str, Any]:
    """把 focus_sessions 行转成接口友好的字典（completed 转 bool）。"""
    return {
        "id": _to_int(row["id"]),
        "task_id": row["task_id"] if row["task_id"] is not None else None,
        "started_at": str(row["started_at"] or ""),
        "ended_at": str(row["ended_at"]) if row["ended_at"] else None,
        "planned_mins": _to_int(row["planned_mins"]),
        "actual_mins": _to_int(row["actual_mins"]),
        "completed": bool(row["completed"]),
    }


# --------------------------------------------------------------------------------------
# 六、专注会话
# --------------------------------------------------------------------------------------

def start_focus_session(
    task_id: int | None = None,
    planned_mins: int = DEFAULT_FOCUS_PLANNED_MINS,
) -> int:
    """开启一段专注计时并返回 ``session_id``；计划时长限制在 1~1440 分钟。"""
    planned = min(max(_to_int(planned_mins, DEFAULT_FOCUS_PLANNED_MINS), 1), 24 * 60)
    task_id_int = _to_int(task_id, 0) or None if task_id is not None else None
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO focus_sessions
                (task_id, started_at, ended_at, planned_mins, actual_mins, completed)
            VALUES (?, ?, NULL, ?, 0, 0)
            """,
            (task_id_int, _now_str(), planned),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def get_focus_session(session_id: int) -> dict[str, Any] | None:
    """按 id 读取单条专注记录，不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM focus_sessions WHERE id = ?", (int(session_id),)).fetchone()
    return _row_to_session(row) if row else None


def end_focus_session(session_id: int, completed: bool = True) -> dict[str, Any] | None:
    """结束专注会话，由后端反算 ``actual_mins = ceil(秒数/60)``。

    幂等：记录已结束后重复调用不再改写 ``ended_at`` / ``actual_mins``，直接返回现状。
    记录不存在时返回 None（由接口层转 404 中文提示）。
    """
    with get_connection(write=True) as conn:
        row = conn.execute("SELECT * FROM focus_sessions WHERE id = ?", (int(session_id),)).fetchone()
        if row is None:
            return None

        if not row["ended_at"]:
            ended_at = _now_str()
            start_dt = _parse_datetime(row["started_at"])
            end_dt = _parse_datetime(ended_at)
            seconds = max((end_dt - start_dt).total_seconds(), 0.0) if start_dt and end_dt else 0.0
            actual_mins = int(math.ceil(seconds / 60.0)) if seconds > 0 else 0
            conn.execute(
                """
                UPDATE focus_sessions
                SET ended_at = ?, actual_mins = ?, completed = ?
                WHERE id = ?
                """,
                (ended_at, actual_mins, 1 if completed else 0, int(session_id)),
            )

        updated = conn.execute("SELECT * FROM focus_sessions WHERE id = ?", (int(session_id),)).fetchone()
        return _row_to_session(updated) if updated else None


def get_active_focus_session() -> dict[str, Any] | None:
    """取最新一条未结束（``ended_at IS NULL``）的专注记录，供刷新页面后恢复计时。"""
    with get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM focus_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
        ).fetchone()
    if row is None:
        return None
    session = _row_to_session(row)
    return {
        "id": session["id"],
        "task_id": session["task_id"],
        "started_at": session["started_at"],
        "planned_mins": session["planned_mins"],
    }


def get_day_focus_sessions(date_str: str) -> list[dict[str, Any]]:
    """取某一天（YYYY-MM-DD）的全部专注记录，按开始时间升序。"""
    start_ts, end_ts = _day_bounds(date_str)
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT * FROM focus_sessions
            WHERE started_at >= ? AND started_at < ?
            ORDER BY started_at ASC, id ASC
            """,
            (start_ts, end_ts),
        ).fetchall()
    return [_row_to_session(row) for row in rows]


def get_all_focus_sessions() -> list[dict[str, Any]]:
    """取全部专注记录（用于本地数据一键导出）。"""
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM focus_sessions ORDER BY id ASC").fetchall()
    return [_row_to_session(row) for row in rows]


# --------------------------------------------------------------------------------------
# 七、统计聚合
# --------------------------------------------------------------------------------------

def get_focus_stats(start_date: str | date | None = None, end_date: str | date | None = None) -> dict[str, Any]:
    """专注统计摘要；不传起止日期时统计全部历史。"""
    where = ""
    params: list[Any] = []
    start = _parse_date(start_date)
    end = _parse_date(end_date)
    if start is not None:
        where += " AND started_at >= ?"
        params.append(f"{start.isoformat()} 00:00:00")
    if end is not None:
        where += " AND started_at < ?"
        params.append(f"{(end + timedelta(days=1)).isoformat()} 00:00:00")

    today_start, today_end = _day_bounds(date.today())
    with get_connection() as conn:
        summary = conn.execute(
            f"""
            SELECT COUNT(*) AS total_sessions,
                   SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) AS completed_sessions,
                   SUM(actual_mins) AS total_focus_mins
            FROM focus_sessions
            WHERE 1 = 1{where}
            """,
            tuple(params),
        ).fetchone()
        today_row = conn.execute(
            "SELECT SUM(actual_mins) AS mins FROM focus_sessions WHERE started_at >= ? AND started_at < ?",
            (today_start, today_end),
        ).fetchone()

    return {
        "total_sessions": _to_int(summary["total_sessions"]),
        "completed_sessions": _to_int(summary["completed_sessions"]),
        "total_focus_mins": _to_int(summary["total_focus_mins"]),
        "today_focus_mins": _to_int(today_row["mins"]),
    }


def get_daily_activity(
    start_date: str | date | None = None,
    end_date: str | date | None = None,
) -> list[dict[str, Any]]:
    """按日汇总专注时长（默认近 84 天，逐日补零升序），供日历进度环渲染。"""
    start = _parse_date(start_date)
    end = _parse_date(end_date)
    if start is None and end is None:
        end = date.today()
        start = end - timedelta(days=83)
    elif start is None and end is not None:
        start = end - timedelta(days=83)
    elif end is None:
        end = date.today()
    assert start is not None and end is not None
    if start > end:
        start, end = end, start

    start_ts = f"{start.isoformat()} 00:00:00"
    end_ts = f"{(end + timedelta(days=1)).isoformat()} 00:00:00"
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT substr(started_at, 1, 10) AS day,
                   SUM(actual_mins) AS mins,
                   SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) AS done_sessions
            FROM focus_sessions
            WHERE started_at >= ? AND started_at < ?
            GROUP BY day
            """,
            (start_ts, end_ts),
        ).fetchall()

    focus_map = {
        row["day"]: (_to_int(row["mins"]), _to_int(row["done_sessions"]))
        for row in rows
        if row["day"]
    }

    activity: list[dict[str, Any]] = []
    cursor = start
    while cursor <= end:
        key = cursor.isoformat()
        mins, done_sessions = focus_map.get(key, (0, 0))
        activity.append(
            {
                "date": key,
                "focus_mins": mins,
                "completed_sessions": done_sessions,
                "is_streak_day": mins > 0,
            }
        )
        cursor += timedelta(days=1)
    return activity


def get_streak_days(reference_date: str | date | None = None) -> int:
    """连续专注天数：当天有实际专注即计入；今天尚未开始时从昨天往前顺延。"""
    today = _parse_date(reference_date) or date.today()
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT DISTINCT substr(started_at, 1, 10) AS day
            FROM focus_sessions
            WHERE actual_mins > 0
              AND substr(started_at, 1, 10) <= ?
            ORDER BY day DESC
            """,
            (today.strftime(DATE_FMT),),
        ).fetchall()

    active_days = {row["day"] for row in rows if row["day"]}
    if not active_days:
        return 0

    cursor = today
    if cursor.strftime(DATE_FMT) not in active_days:
        cursor -= timedelta(days=1)
    streak = 0
    while cursor.strftime(DATE_FMT) in active_days:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


# --------------------------------------------------------------------------------------
# 八、系统配置
# --------------------------------------------------------------------------------------

def get_setting(key: str, default: str = "") -> str:
    """读取单个配置值，不存在或读失败时返回 ``default``。"""
    try:
        with get_connection() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
        if row is None or row["value"] is None:
            return default
        return str(row["value"])
    except sqlite3.Error as exc:
        logger.warning("读取配置 %s 失败：%s", key, exc)
        return default


def set_setting(key: str, value: Any) -> bool:
    """写入或更新单个配置项（UPSERT）。"""
    clean_key = _clean_text(key)
    if not clean_key:
        return False
    with get_connection(write=True) as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (clean_key, "" if value is None else str(value)),
        )
    return True


def get_all_settings() -> dict[str, str]:
    """读取全部本地配置字典。"""
    with get_connection() as conn:
        rows = conn.execute("SELECT key, value FROM app_settings").fetchall()
    return {row["key"]: ("" if row["value"] is None else str(row["value"])) for row in rows}


def get_daily_goal_mins() -> int:
    """动态读取每日专注目标（默认 90，合法范围 15~720，越界自动收敛）。"""
    raw = get_setting("focus.daily_goal_mins", "")
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_DAILY_FOCUS_GOAL_MINS
    return min(max(value, MIN_DAILY_FOCUS_GOAL_MINS), MAX_DAILY_FOCUS_GOAL_MINS)


def get_legacy_api_config() -> dict[str, str]:
    """读取旧版单配置大模型键（兼容历史 `app_settings.api_key`）。"""
    settings = get_all_settings()
    return {
        "api_base_url": settings.get("api_base_url", ""),
        "api_key": settings.get("api_key", ""),
        "model_name": settings.get("model_name", ""),
    }


# --------------------------------------------------------------------------------------
# 九、模型调用心跳
# --------------------------------------------------------------------------------------

def log_llm_call(
    feature: str,
    model: str,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    latency_ms: int = 0,
    ok: bool = True,
    error_code: str = "",
) -> int:
    """写入一次模型调用心跳与 Token 消耗记录，返回日志 id。"""
    prompt = max(_to_int(prompt_tokens), 0)
    completion = max(_to_int(completion_tokens), 0)
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO llm_call_log
                (ts, feature, model, prompt_tokens, completion_tokens,
                 total_tokens, latency_ms, ok, error_code)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _now_str(),
                _clean_text(feature, "chat")[:64],
                _clean_text(model)[:128],
                prompt,
                completion,
                prompt + completion,
                max(_to_int(latency_ms), 0),
                1 if ok else 0,
                _clean_text(error_code)[:200],
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def get_last_llm_call() -> dict[str, Any] | None:
    """读取最近一次模型调用心跳，无记录返回 None。"""
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM llm_call_log ORDER BY id DESC LIMIT 1").fetchone()
    if row is None:
        return None
    return {
        "id": _to_int(row["id"]),
        "ts": str(row["ts"] or ""),
        "feature": str(row["feature"] or ""),
        "model": str(row["model"] or ""),
        "latency_ms": _to_int(row["latency_ms"]),
        "ok": bool(row["ok"]),
        "error_code": str(row["error_code"] or ""),
    }


def get_home_summary() -> dict[str, Any]:
    """首页大厅汇总：连续天数、今日/累计时长、会话数、每日目标与未结束会话。"""
    focus = get_focus_stats()
    return {
        "streak_days": get_streak_days(),
        "today_focus_mins": focus["today_focus_mins"],
        "total_focus_mins": focus["total_focus_mins"],
        "completed_sessions": focus["completed_sessions"],
        "total_sessions": focus["total_sessions"],
        "daily_goal_mins": get_daily_goal_mins(),
        "active_session": get_active_focus_session(),
    }


# --------------------------------------------------------------------------------------
# 十、Phase 2 · 学习目标（study_goals）
# --------------------------------------------------------------------------------------

DEFAULT_GOAL_COLOR = "#227ead"
GOAL_STATUS_VALUES = ("active", "completed", "archived")
TASK_EST_MINS_MIN = 5
TASK_EST_MINS_MAX = 240
REFLECTION_MASTERY_MIN = 0
REFLECTION_MASTERY_MAX = 3


def _row_get(row: sqlite3.Row, key: str, default: Any = None) -> Any:
    """安全读取可选列（LEFT JOIN 未命中该列时返回默认值）。"""
    try:
        return row[key]
    except (IndexError, KeyError):
        return default


def _json_dumps(value: Any) -> str:
    """把认知卡问答列表序列化为紧凑 JSON 字符串，失败降级为空数组。"""
    try:
        return json.dumps(value if isinstance(value, list) else [], ensure_ascii=False)
    except (TypeError, ValueError):
        return "[]"


def _json_loads_qa(raw: Any) -> list[dict[str, str]]:
    """把 `ai_questions_json` 反序列化为 `[{question, user_answer, feedback}]`，脏数据降级为空列表。"""
    try:
        data = json.loads(str(raw or "[]"))
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    items: list[dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        items.append(
            {
                "question": _clean_text(item.get("question")),
                "user_answer": _clean_text(item.get("user_answer")),
                "feedback": _clean_text(item.get("feedback")),
            }
        )
    return items


def _row_to_goal(row: sqlite3.Row) -> dict[str, Any]:
    """把 study_goals 行转成接口友好字典（空截止日转 None）。"""
    target = row["target_date"]
    return {
        "id": _to_int(row["id"]),
        "title": str(row["title"] or ""),
        "description": str(row["description"] or ""),
        "color": str(row["color"] or DEFAULT_GOAL_COLOR),
        "target_date": str(target) if target else None,
        "current_stage": str(row["current_stage"] or ""),
        "status": str(row["status"] or "active"),
        "sort_order": _to_int(row["sort_order"]),
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


def list_goals(status: str = "active") -> list[dict[str, Any]]:
    """按状态筛选学习目标（`all` 表示全部），排序 `sort_order ASC, id DESC`。"""
    sql = "SELECT * FROM study_goals"
    params: list[Any] = []
    if status in GOAL_STATUS_VALUES:
        sql += " WHERE status = ?"
        params.append(status)
    sql += " ORDER BY sort_order ASC, id DESC"
    with get_connection() as conn:
        rows = conn.execute(sql, tuple(params)).fetchall()
    return [_row_to_goal(row) for row in rows]


def get_goal(goal_id: int) -> dict[str, Any] | None:
    """按 id 读取单个学习目标，不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM study_goals WHERE id = ?", (_to_int(goal_id),)).fetchone()
    return _row_to_goal(row) if row else None


def create_goal(
    title: str,
    description: str = "",
    color: str = DEFAULT_GOAL_COLOR,
    target_date: str | None = None,
    current_stage: str = "",
    sort_order: int = 0,
) -> int:
    """新建学习目标并返回 id（创建与更新时间戳相同）。"""
    now = _now_str()
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO study_goals
                (title, description, color, target_date, current_stage, status, sort_order, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
            """,
            (
                _clean_text(title),
                _clean_text(description),
                _clean_text(color, DEFAULT_GOAL_COLOR),
                target_date or None,
                _clean_text(current_stage),
                _to_int(sort_order),
                now,
                now,
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def update_goal(goal_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新学习目标并刷新 `updated_at`；目标不存在返回 None。"""
    allowed = ("title", "description", "color", "target_date", "current_stage", "status", "sort_order")
    sets: list[str] = []
    params: list[Any] = []
    for key in allowed:
        if key in fields:
            sets.append(f"{key} = ?")
            params.append(None if fields[key] is None else fields[key])
    sets.append("updated_at = ?")
    params.append(_now_str())
    params.append(_to_int(goal_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE study_goals SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
        row = conn.execute("SELECT * FROM study_goals WHERE id = ?", (_to_int(goal_id),)).fetchone()
    return _row_to_goal(row) if row else None


def delete_goal(goal_id: int) -> bool:
    """删除学习目标及其下属行动项与 Skill 绑定。

    数据保护铁律：先将下属任务的 `focus_sessions.task_id`、
    `study_reflections.goal_id/task_id` 置为 NULL，再删除行动项、目标行与
    `goal_skill_bindings` 中的绑定行，历史专注记录、认知卡与 `ai_skills` 技能本体 100% 保留。
    Phase 3 起同步把 `study_resources.goal_id` 与 `resource_notes.goal_id` 置 NULL，
    **绝不删除用户的课程资料书签与学习笔记**。
    """
    gid = _to_int(goal_id)
    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
            return False
        task_ids = [
            _to_int(row["id"])
            for row in conn.execute("SELECT id FROM goal_tasks WHERE goal_id = ?", (gid,)).fetchall()
        ]
        if task_ids:
            placeholders = ",".join("?" for _ in task_ids)
            conn.execute(
                f"UPDATE focus_sessions SET task_id = NULL WHERE task_id IN ({placeholders})", tuple(task_ids)
            )
            conn.execute(
                f"UPDATE study_reflections SET task_id = NULL WHERE task_id IN ({placeholders})", tuple(task_ids)
            )
        conn.execute("UPDATE study_reflections SET goal_id = NULL WHERE goal_id = ?", (gid,))
        conn.execute("DELETE FROM goal_tasks WHERE goal_id = ?", (gid,))
        # 仅解绑该目标的 Skill，绝不删除 ai_skills 技能本体（专 Skill 专办铁律）
        conn.execute("DELETE FROM goal_skill_bindings WHERE goal_id = ?", (gid,))
        # 仅解绑资料与笔记的目标归属，资料本体与笔记一条都不删（Phase 3 删除保护铁律）
        conn.execute("UPDATE study_resources SET goal_id = NULL WHERE goal_id = ?", (gid,))
        conn.execute("UPDATE resource_notes SET goal_id = NULL WHERE goal_id = ?", (gid,))
        conn.execute("DELETE FROM study_goals WHERE id = ?", (gid,))
    return True


def get_goal_task_stats(goal_ids: list[int] | None = None) -> dict[int, dict[str, int]]:
    """批量统计每个目标的行动项总数、已完成数与关联专注总时长（分钟）。

    `total_focus_mins` 通过 `focus_sessions.task_id -> goal_tasks.goal_id` 关联汇总，
    自由专注（`task_id IS NULL`）不计入任何目标。
    """
    ids = [_to_int(item) for item in (goal_ids or []) if _to_int(item) > 0]
    if not ids:
        return {}
    placeholders = ",".join("?" for _ in ids)
    stats: dict[int, dict[str, int]] = {
        gid: {"total_tasks": 0, "completed_tasks": 0, "total_focus_mins": 0} for gid in ids
    }
    with get_connection() as conn:
        task_rows = conn.execute(
            f"""
            SELECT goal_id, COUNT(*) AS total_tasks,
                   SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed_tasks
            FROM goal_tasks
            WHERE goal_id IN ({placeholders})
            GROUP BY goal_id
            """,
            tuple(ids),
        ).fetchall()
        focus_rows = conn.execute(
            f"""
            SELECT t.goal_id AS gid, SUM(s.actual_mins) AS mins
            FROM focus_sessions s
            JOIN goal_tasks t ON s.task_id = t.id
            WHERE t.goal_id IN ({placeholders})
            GROUP BY t.goal_id
            """,
            tuple(ids),
        ).fetchall()
    for row in task_rows:
        gid = _to_int(row["goal_id"])
        if gid in stats:
            stats[gid]["total_tasks"] = _to_int(row["total_tasks"])
            stats[gid]["completed_tasks"] = _to_int(row["completed_tasks"])
    for row in focus_rows:
        gid = _to_int(row["gid"])
        if gid in stats:
            stats[gid]["total_focus_mins"] = _to_int(row["mins"])
    return stats


# --------------------------------------------------------------------------------------
# 十一、Phase 2 · 极简行动项（goal_tasks）
# --------------------------------------------------------------------------------------

_TASK_SELECT = """
SELECT t.*, g.title AS goal_title, g.color AS goal_color, g.sort_order AS goal_sort_order
FROM goal_tasks t
LEFT JOIN study_goals g ON t.goal_id = g.id
"""


def _row_to_task(row: sqlite3.Row) -> dict[str, Any]:
    """把 goal_tasks 行（含目标左连接字段）转成接口友好字典。"""
    goal_id = row["goal_id"]
    planned = row["planned_date"]
    completed_at = row["completed_at"]
    return {
        "id": _to_int(row["id"]),
        "goal_id": _to_int(goal_id) if goal_id is not None else None,
        "goal_title": _clean_text(_row_get(row, "goal_title")),
        "goal_color": _clean_text(_row_get(row, "goal_color")),
        "title": str(row["title"] or ""),
        "stage_label": str(row["stage_label"] or ""),
        "planned_date": str(planned) if planned else None,
        "est_mins": _to_int(row["est_mins"], 25),
        "status": str(row["status"] or "todo"),
        "completed_at": str(completed_at) if completed_at else None,
        "sort_order": _to_int(row["sort_order"]),
        "created_at": str(row["created_at"] or ""),
    }


def list_tasks(goal_id: int | None = None, status: str = "all") -> list[dict[str, Any]]:
    """查询行动项列表，可按目标与状态（`all` / `todo` / `done`）过滤。"""
    clauses: list[str] = []
    params: list[Any] = []
    if goal_id is not None:
        clauses.append("t.goal_id = ?")
        params.append(_to_int(goal_id))
    if status in ("todo", "done"):
        clauses.append("t.status = ?")
        params.append(status)
    sql = _TASK_SELECT
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY t.sort_order ASC, t.id ASC"
    with get_connection() as conn:
        rows = conn.execute(sql, tuple(params)).fetchall()
    return [_row_to_task(row) for row in rows]


def get_task(task_id: int) -> dict[str, Any] | None:
    """按 id 读取单个行动项（含目标标题与色值），不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute(f"{_TASK_SELECT} WHERE t.id = ?", (_to_int(task_id),)).fetchone()
    return _row_to_task(row) if row else None


def create_task(
    title: str,
    goal_id: int | None = None,
    stage_label: str = "",
    planned_date: str | None = None,
    est_mins: int = 25,
    sort_order: int = 0,
) -> int:
    """新建单条行动项并返回 id（预估时长收敛到 5~240 分钟）。"""
    est = min(max(_to_int(est_mins, 25), TASK_EST_MINS_MIN), TASK_EST_MINS_MAX)
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO goal_tasks
                (goal_id, title, stage_label, planned_date, est_mins, status, completed_at, sort_order, created_at)
            VALUES (?, ?, ?, ?, ?, 'todo', NULL, ?, ?)
            """,
            (
                _to_int(goal_id) if goal_id is not None else None,
                _clean_text(title),
                _clean_text(stage_label),
                planned_date or None,
                est,
                _to_int(sort_order),
                _now_str(),
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def create_tasks_batch(goal_id: int | None, items: list[dict[str, Any]]) -> list[int]:
    """在单个 `BEGIN IMMEDIATE` 事务中原子批量写入行动项，返回新 id 列表。

    任一插入失败则整批回滚，绝不留下半截计划（专供 AI 计划勾删后一键保存）。
    """
    gid = _to_int(goal_id) if goal_id is not None else None
    created: list[int] = []
    with get_connection(write=True) as conn:
        for item in items:
            est = min(max(_to_int(item.get("est_mins"), 25), TASK_EST_MINS_MIN), TASK_EST_MINS_MAX)
            cursor = conn.execute(
                """
                INSERT INTO goal_tasks
                    (goal_id, title, stage_label, planned_date, est_mins, status, completed_at, sort_order, created_at)
                VALUES (?, ?, ?, ?, ?, 'todo', NULL, ?, ?)
                """,
                (
                    gid,
                    _clean_text(item.get("title")),
                    _clean_text(item.get("stage_label")),
                    _clean_text(item.get("planned_date")) or None,
                    est,
                    _to_int(item.get("sort_order")),
                    _now_str(),
                ),
            )
            created.append(int(cursor.lastrowid) if cursor.lastrowid is not None else 0)
    return created


def update_task(task_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新行动项；切到 `done` 自动写 `completed_at`，切回 `todo` 自动清空。"""
    allowed = ("goal_id", "title", "stage_label", "planned_date", "est_mins", "status", "sort_order")
    sets: list[str] = []
    params: list[Any] = []
    for key in allowed:
        if key in fields:
            sets.append(f"{key} = ?")
            params.append(None if fields[key] is None else fields[key])
    if "status" in fields:
        if fields["status"] == "done":
            sets.append("completed_at = ?")
            params.append(_now_str())
        else:
            sets.append("completed_at = NULL")
    if not sets:
        return get_task(task_id)
    params.append(_to_int(task_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE goal_tasks SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
    return get_task(task_id)


def delete_task(task_id: int) -> bool:
    """删除行动项，但先把 `focus_sessions.task_id` 与 `study_reflections.task_id` 置空。

    历史专注记录与认知卡绝不级联删除（数据保护铁律）。
    """
    tid = _to_int(task_id)
    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM goal_tasks WHERE id = ?", (tid,)).fetchone() is None:
            return False
        conn.execute("UPDATE focus_sessions SET task_id = NULL WHERE task_id = ?", (tid,))
        conn.execute("UPDATE study_reflections SET task_id = NULL WHERE task_id = ?", (tid,))
        conn.execute("DELETE FROM goal_tasks WHERE id = ?", (tid,))
    return True


def get_today_task_queue(limit: int = 3, today: str | date | None = None) -> dict[str, Any]:
    """「今日最多 3 件事」温和顺延队列。

    仅从 `status='todo'` 且（所属目标为 `active` 或独立任务 `goal_id IS NULL`）中挑选：
    1. 优先级 1：`planned_date == today`（`sort_order ASC, id ASC`）
    2. 优先级 2：`planned_date < today`（温和顺延项，`planned_date DESC, sort_order ASC, id ASC`）
    3. 优先级 3：`planned_date IS NULL`（按目标 `sort_order ASC, task.sort_order ASC, task.id ASC`）
    """
    day = _parse_date(today) or date.today()
    day_str = day.isoformat()
    cap = min(max(_to_int(limit, 3), 1), 10)
    eligible = "t.status = 'todo' AND (t.goal_id IS NULL OR g.status = 'active')"
    with get_connection() as conn:
        rows = conn.execute(
            f"""
            {_TASK_SELECT}
            WHERE {eligible} AND (t.planned_date IS NULL OR t.planned_date <= ?)
            ORDER BY
                CASE
                    WHEN t.planned_date = ? THEN 0
                    WHEN t.planned_date IS NOT NULL THEN 1
                    ELSE 2
                END ASC,
                CASE WHEN t.planned_date IS NOT NULL AND t.planned_date < ? THEN t.planned_date END DESC,
                CASE WHEN t.planned_date IS NULL THEN COALESCE(g.sort_order, 0) ELSE 0 END ASC,
                t.sort_order ASC,
                t.id ASC
            LIMIT ?
            """,
            (day_str, day_str, day_str, cap),
        ).fetchall()
        done_row = conn.execute(
            """
            SELECT COUNT(*) FROM goal_tasks
            WHERE status = 'done' AND substr(COALESCE(completed_at, ''), 1, 10) = ?
            """,
            (day_str,),
        ).fetchone()
        pending_row = conn.execute(
            f"SELECT COUNT(*) FROM goal_tasks t LEFT JOIN study_goals g ON t.goal_id = g.id WHERE {eligible}"
        ).fetchone()
    return {
        "date": day_str,
        "limit": cap,
        "items": [_row_to_task(row) for row in rows],
        "done_today_count": _to_int(done_row[0]) if done_row else 0,
        "pending_total_count": _to_int(pending_row[0]) if pending_row else 0,
    }


def get_all_tasks() -> list[dict[str, Any]]:
    """取全部行动项（用于本地数据一键导出）。"""
    return list_tasks(status="all")


# --------------------------------------------------------------------------------------
# 十二、Phase 2 · 收工小结与认知卡（study_reflections）
# --------------------------------------------------------------------------------------

_REFLECTION_SELECT = """
SELECT r.*, g.title AS goal_title, t.title AS task_title
FROM study_reflections r
LEFT JOIN study_goals g ON r.goal_id = g.id
LEFT JOIN goal_tasks t ON r.task_id = t.id
"""


def _row_to_reflection(row: sqlite3.Row) -> dict[str, Any]:
    """把 study_reflections 行（含目标/任务标题）转成字典，问答 JSON 反序列化为数组。"""
    session_id = row["session_id"]
    goal_id = row["goal_id"]
    task_id = row["task_id"]
    return {
        "id": _to_int(row["id"]),
        "session_id": _to_int(session_id) if session_id is not None else None,
        "goal_id": _to_int(goal_id) if goal_id is not None else None,
        "goal_title": _clean_text(_row_get(row, "goal_title")),
        "task_id": _to_int(task_id) if task_id is not None else None,
        "task_title": _clean_text(_row_get(row, "task_title")),
        "date": str(row["date"] or ""),
        "user_note": str(row["user_note"] or ""),
        "ai_questions": _json_loads_qa(row["ai_questions_json"]),
        "knowledge_card": str(row["knowledge_card"] or ""),
        "mastery_level": _to_int(row["mastery_level"]),
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


def list_reflections(
    goal_id: int | None = None,
    date_str: str | None = None,
    limit: int | None = 30,
) -> list[dict[str, Any]]:
    """查询收工小结，可按目标/日期过滤，默认按创建时间倒序取 30 条（`limit=None` 取全部）。"""
    clauses: list[str] = []
    params: list[Any] = []
    if goal_id is not None:
        clauses.append("r.goal_id = ?")
        params.append(_to_int(goal_id))
    if date_str:
        clauses.append("r.date = ?")
        params.append(str(date_str))
    sql = _REFLECTION_SELECT
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY r.created_at DESC, r.id DESC"
    if limit is not None:
        sql += " LIMIT ?"
        params.append(max(_to_int(limit, 30), 1))
    with get_connection() as conn:
        rows = conn.execute(sql, tuple(params)).fetchall()
    return [_row_to_reflection(row) for row in rows]


def get_reflection(reflection_id: int) -> dict[str, Any] | None:
    """按 id 读取单条收工小结，不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute(f"{_REFLECTION_SELECT} WHERE r.id = ?", (_to_int(reflection_id),)).fetchone()
    return _row_to_reflection(row) if row else None


def create_reflection(
    date_str: str,
    user_note: str = "",
    session_id: int | None = None,
    goal_id: int | None = None,
    task_id: int | None = None,
    ai_questions: list[dict[str, Any]] | None = None,
    knowledge_card: str = "",
    mastery_level: int = 0,
) -> int:
    """新建收工小结/认知卡并返回 id（`date` 由调用方保证为 `YYYY-MM-DD`）。"""
    now = _now_str()
    mastery = min(max(_to_int(mastery_level), REFLECTION_MASTERY_MIN), REFLECTION_MASTERY_MAX)
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO study_reflections
                (session_id, goal_id, task_id, date, user_note, ai_questions_json,
                 knowledge_card, mastery_level, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _to_int(session_id) if session_id is not None else None,
                _to_int(goal_id) if goal_id is not None else None,
                _to_int(task_id) if task_id is not None else None,
                str(date_str),
                _clean_text(user_note),
                _json_dumps(ai_questions),
                _clean_text(knowledge_card),
                mastery,
                now,
                now,
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def update_reflection(reflection_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新收工小结并刷新 `updated_at`；不存在返回 None。"""
    allowed = ("user_note", "knowledge_card", "mastery_level", "date")
    sets: list[str] = []
    params: list[Any] = []
    for key in allowed:
        if key in fields:
            sets.append(f"{key} = ?")
            params.append(None if fields[key] is None else fields[key])
    if "ai_questions" in fields:
        sets.append("ai_questions_json = ?")
        params.append(_json_dumps(fields["ai_questions"]))
    sets.append("updated_at = ?")
    params.append(_now_str())
    params.append(_to_int(reflection_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE study_reflections SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
    return get_reflection(reflection_id)


def delete_reflection(reflection_id: int) -> bool:
    """删除收工小结（仅删除认知卡本身，不影响专注记录与目标任务）。"""
    with get_connection(write=True) as conn:
        cursor = conn.execute("DELETE FROM study_reflections WHERE id = ?", (_to_int(reflection_id),))
        return cursor.rowcount > 0


def get_reflection_counts_between(start_date: str | date, end_date: str | date) -> dict[str, int]:
    """统计区间内每天的认知卡条数，键为 `YYYY-MM-DD`（供日历格子星标）。"""
    start = _parse_date(start_date)
    end = _parse_date(end_date)
    if start is None or end is None:
        return {}
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT date, COUNT(*) AS total FROM study_reflections
            WHERE date >= ? AND date <= ?
            GROUP BY date
            """,
            (start.isoformat(), end.isoformat()),
        ).fetchall()
    return {str(row["date"]): _to_int(row["total"]) for row in rows if row["date"]}


def get_reflections_by_date(date_str: str) -> list[dict[str, Any]]:
    """取某一天的全部认知卡（按创建时间正序，供「学习时光机」时间线展示）。"""
    target = _parse_date(date_str)
    if target is None:
        return []
    with get_connection() as conn:
        rows = conn.execute(
            f"{_REFLECTION_SELECT} WHERE r.date = ? ORDER BY r.created_at ASC, r.id ASC",
            (target.isoformat(),),
        ).fetchall()
    return [_row_to_reflection(row) for row in rows]


def get_all_reflections() -> list[dict[str, Any]]:
    """取全部收工小结（用于本地数据一键导出）。"""
    with get_connection() as conn:
        rows = conn.execute(f"{_REFLECTION_SELECT} ORDER BY r.id ASC").fetchall()
    return [_row_to_reflection(row) for row in rows]


# --------------------------------------------------------------------------------------
# 十三、Phase 2 · 日历与首页联动辅助
# --------------------------------------------------------------------------------------

def get_goal_milestones_between(start_date: str | date, end_date: str | date) -> dict[str, list[dict[str, Any]]]:
    """按月历网格区间取出活跃目标的截止日里程碑，键为 `YYYY-MM-DD`。"""
    start = _parse_date(start_date)
    end = _parse_date(end_date)
    if start is None or end is None:
        return {}
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT id, title, color, target_date FROM study_goals
            WHERE status = 'active' AND target_date IS NOT NULL
              AND target_date >= ? AND target_date <= ?
            ORDER BY sort_order ASC, id ASC
            """,
            (start.isoformat(), end.isoformat()),
        ).fetchall()
    milestones: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        key = str(row["target_date"])
        milestones.setdefault(key, []).append(
            {
                "id": _to_int(row["id"]),
                "title": str(row["title"] or ""),
                "color": str(row["color"] or DEFAULT_GOAL_COLOR),
            }
        )
    return milestones


def get_day_sessions_detailed(date_str: str) -> list[dict[str, Any]]:
    """取某天专注记录并左连接补齐 `task_title` / `goal_title`（自由专注为空串）。"""
    start_ts, end_ts = _day_bounds(date_str)
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT s.*, t.title AS task_title, g.title AS goal_title
            FROM focus_sessions s
            LEFT JOIN goal_tasks t ON s.task_id = t.id
            LEFT JOIN study_goals g ON t.goal_id = g.id
            WHERE s.started_at >= ? AND s.started_at < ?
            ORDER BY s.started_at ASC, s.id ASC
            """,
            (start_ts, end_ts),
        ).fetchall()
    sessions: list[dict[str, Any]] = []
    for row in rows:
        item = _row_to_session(row)
        item["task_title"] = _clean_text(_row_get(row, "task_title"))
        item["goal_title"] = _clean_text(_row_get(row, "goal_title"))
        sessions.append(item)
    return sessions


def get_all_goals() -> list[dict[str, Any]]:
    """取全部学习目标（含归档，用于本地数据一键导出）。"""
    return list_goals(status="all")


# --------------------------------------------------------------------------------------
# 十四、Phase 2 · V1.6「专 Skill 专办」技能库（ai_skills）与目标绑定（goal_skill_bindings）
# --------------------------------------------------------------------------------------

MAX_ACTIVE_SKILLS_PER_GOAL = 2
SKILL_SOURCE_TYPES = ("manual", "upload", "git", "ai_generated")
SKILL_NAME_MAX = 60
SKILL_DESC_MAX = 200
SKILL_INSTRUCTIONS_MAX = 6000
SKILL_SOURCE_REF_MAX = 300
SKILL_NEEDS_CONDENSE_CHARS = 2000

ACTIVE_SKILL_LIMIT_DETAIL = (
    "单个学习目标最多同时激活 2 个 Skill，以避免指令冲突与 Token 暴涨，请先解绑其中一个。"
)


class SkillLimitError(ValueError):
    """单目标激活 Skill 超过上限的业务异常（路由层翻译成 HTTP 400）。"""


class SkillNotFoundError(LookupError):
    """目标或 Skill 不存在（路由层翻译成 HTTP 404）。"""


def _clamp_text(value: Any, limit: int) -> str:
    """去空白并硬截断到指定字符数（防御性兜底，业务校验以 Pydantic 为准）。"""
    return _clean_text(value)[:limit]


def _row_to_skill(row: sqlite3.Row, bound_goal_ids: list[int] | None = None) -> dict[str, Any]:
    """把 ai_skills 行转成接口友好字典，实时计算字数、浓缩提示与绑定目标。"""
    instructions = str(row["instructions"] or "")
    char_count = len(instructions)
    return {
        "id": _to_int(row["id"]),
        "name": str(row["name"] or ""),
        "description": str(row["description"] or ""),
        "instructions": instructions,
        "source_type": str(row["source_type"] or "manual"),
        "source_ref": str(row["source_ref"] or ""),
        "char_count": char_count,
        "needs_condense": char_count > SKILL_NEEDS_CONDENSE_CHARS,
        "bound_goal_ids": sorted({_to_int(item) for item in (bound_goal_ids or [])}),
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


def _skill_bindings_map() -> dict[int, list[int]]:
    """一次性取出全部绑定关系（`skill_id -> [goal_id...]`），避免列表查询 N+1。"""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT skill_id, goal_id FROM goal_skill_bindings ORDER BY goal_id ASC, id ASC"
        ).fetchall()
    bindings: dict[int, list[int]] = {}
    for row in rows:
        bindings.setdefault(_to_int(row["skill_id"]), []).append(_to_int(row["goal_id"]))
    return bindings


def _active_skill_count(conn: sqlite3.Connection, goal_id: int) -> int:
    """统计某目标当前处于激活态（`enabled=1`）的 Skill 数量。"""
    row = conn.execute(
        "SELECT COUNT(*) FROM goal_skill_bindings WHERE goal_id = ? AND enabled = 1", (goal_id,)
    ).fetchone()
    return _to_int(row[0]) if row else 0


def list_skills() -> list[dict[str, Any]]:
    """按 `updated_at DESC, id DESC` 返回技能库全部 Skill（含实时字数与绑定目标）。"""
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM ai_skills ORDER BY updated_at DESC, id DESC").fetchall()
    bindings = _skill_bindings_map()
    return [_row_to_skill(row, bindings.get(_to_int(row["id"]), [])) for row in rows]


def get_skill(skill_id: int) -> dict[str, Any] | None:
    """按 id 读取单个 Skill，不存在返回 None。"""
    sid = _to_int(skill_id)
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM ai_skills WHERE id = ?", (sid,)).fetchone()
    if row is None:
        return None
    return _row_to_skill(row, _skill_bindings_map().get(sid, []))


def create_skill(
    name: str,
    instructions: str,
    description: str = "",
    source_type: str = "manual",
    source_ref: str = "",
    bind_goal_id: int | None = None,
) -> int:
    """新建 Skill 并返回 id；传 `bind_goal_id` 时在同一事务内校验并一步绑定。

    原子一致性：目标不存在抛 :class:`SkillNotFoundError`，该目标已满 2 个激活 Skill
    抛 :class:`SkillLimitError`，两种情况都不会留下半截 Skill。
    """
    name_val = _clamp_text(name, SKILL_NAME_MAX)
    if not name_val:
        raise ValueError("Skill 名称不能为空。")
    instructions_val = str(instructions or "").strip()[:SKILL_INSTRUCTIONS_MAX]
    if not instructions_val:
        raise ValueError("Skill 指令正文不能为空。")
    desc_val = _clamp_text(description, SKILL_DESC_MAX)
    source_val = source_type if source_type in SKILL_SOURCE_TYPES else "manual"
    ref_val = _clamp_text(source_ref, SKILL_SOURCE_REF_MAX)
    gid = _to_int(bind_goal_id) if bind_goal_id is not None else None
    now = _now_str()

    with get_connection(write=True) as conn:
        if gid is not None:
            if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
                raise SkillNotFoundError("该学习目标不存在，可能已被删除。")
            if _active_skill_count(conn, gid) >= MAX_ACTIVE_SKILLS_PER_GOAL:
                raise SkillLimitError(ACTIVE_SKILL_LIMIT_DETAIL)
        cursor = conn.execute(
            """
            INSERT INTO ai_skills
                (name, description, instructions, source_type, source_ref, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (name_val, desc_val, instructions_val, source_val, ref_val, now, now),
        )
        skill_id = int(cursor.lastrowid) if cursor.lastrowid is not None else 0
        if gid is not None and skill_id > 0:
            conn.execute(
                """
                INSERT INTO goal_skill_bindings (goal_id, skill_id, enabled, created_at)
                VALUES (?, ?, 1, ?)
                """,
                (gid, skill_id, now),
            )
        return skill_id


def update_skill(skill_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新 `name` / `description` / `instructions` 并刷新 `updated_at`；不存在返回 None。"""
    sets: list[str] = []
    params: list[Any] = []
    for key in ("name", "description", "instructions"):
        if key not in fields or fields[key] is None:
            continue
        if key == "name":
            text = _clamp_text(fields[key], SKILL_NAME_MAX)
            if not text:
                raise ValueError("Skill 名称不能为空。")
        elif key == "instructions":
            text = str(fields[key]).strip()[:SKILL_INSTRUCTIONS_MAX]
            if not text:
                raise ValueError("Skill 指令正文不能为空。")
        else:
            text = _clamp_text(fields[key], SKILL_DESC_MAX)
        sets.append(f"{key} = ?")
        params.append(text)
    if not sets:
        return get_skill(skill_id)
    sets.append("updated_at = ?")
    params.append(_now_str())
    params.append(_to_int(skill_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE ai_skills SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
    return get_skill(skill_id)


def delete_skill(skill_id: int) -> bool:
    """删除 Skill 并同步清理其全部目标绑定行；不存在返回 False。"""
    sid = _to_int(skill_id)
    with get_connection(write=True) as conn:
        cursor = conn.execute("DELETE FROM ai_skills WHERE id = ?", (sid,))
        if cursor.rowcount == 0:
            return False
        conn.execute("DELETE FROM goal_skill_bindings WHERE skill_id = ?", (sid,))
    return True


def list_goal_skills(goal_id: int) -> list[dict[str, Any]]:
    """返回某目标已绑定的 Skill 列表（按绑定先后顺序）；目标不存在抛 `LookupError`。"""
    gid = _to_int(goal_id)
    with get_connection() as conn:
        if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
            raise SkillNotFoundError("该学习目标不存在，可能已被删除。")
        rows = conn.execute(
            """
            SELECT s.*,
                   b.goal_id AS bind_goal_id,
                   b.enabled AS bind_enabled,
                   b.created_at AS bind_created_at
            FROM goal_skill_bindings b
            JOIN ai_skills s ON s.id = b.skill_id
            WHERE b.goal_id = ?
            ORDER BY b.id ASC
            """,
            (gid,),
        ).fetchall()
    bindings = _skill_bindings_map()
    return [
        {
            "goal_id": _to_int(row["bind_goal_id"]),
            "skill_id": _to_int(row["id"]),
            "enabled": bool(row["bind_enabled"]),
            "created_at": str(row["bind_created_at"] or ""),
            "skill": _row_to_skill(row, bindings.get(_to_int(row["id"]), [])),
        }
        for row in rows
    ]


def replace_goal_skills(goal_id: int, skill_ids: list[int] | None) -> list[dict[str, Any]]:
    """单事务原子替换某目标的 Skill 绑定列表（去重保序，激活上限 2 个）。"""
    gid = _to_int(goal_id)
    unique: list[int] = []
    for item in skill_ids or []:
        sid = _to_int(item)
        if sid > 0 and sid not in unique:
            unique.append(sid)
    if len(unique) > MAX_ACTIVE_SKILLS_PER_GOAL:
        raise SkillLimitError(ACTIVE_SKILL_LIMIT_DETAIL)

    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
            raise SkillNotFoundError("该学习目标不存在，可能已被删除。")
        if unique:
            placeholders = ",".join("?" for _ in unique)
            found = {
                _to_int(row["id"])
                for row in conn.execute(
                    f"SELECT id FROM ai_skills WHERE id IN ({placeholders})", tuple(unique)
                ).fetchall()
            }
            missing = [sid for sid in unique if sid not in found]
            if missing:
                raise SkillNotFoundError(f"Skill（id={missing[0]}）不存在，可能已被删除。")
        conn.execute("DELETE FROM goal_skill_bindings WHERE goal_id = ?", (gid,))
        now = _now_str()
        for sid in unique:
            conn.execute(
                """
                INSERT INTO goal_skill_bindings (goal_id, skill_id, enabled, created_at)
                VALUES (?, ?, 1, ?)
                """,
                (gid, sid, now),
            )
    return list_goal_skills(gid)


def bind_goal_skill(goal_id: int, skill_id: int) -> dict[str, Any]:
    """一键绑定并激活 Skill；已绑定幂等返回，未绑定且已满 2 个抛 `SkillLimitError`。"""
    gid = _to_int(goal_id)
    sid = _to_int(skill_id)
    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
            raise SkillNotFoundError("该学习目标不存在，可能已被删除。")
        if conn.execute("SELECT 1 FROM ai_skills WHERE id = ?", (sid,)).fetchone() is None:
            raise SkillNotFoundError("该 Skill 不存在，可能已被删除。")
        existing = conn.execute(
            "SELECT 1 FROM goal_skill_bindings WHERE goal_id = ? AND skill_id = ?", (gid, sid)
        ).fetchone()
        if existing is None:
            if _active_skill_count(conn, gid) >= MAX_ACTIVE_SKILLS_PER_GOAL:
                raise SkillLimitError(ACTIVE_SKILL_LIMIT_DETAIL)
            conn.execute(
                """
                INSERT INTO goal_skill_bindings (goal_id, skill_id, enabled, created_at)
                VALUES (?, ?, 1, ?)
                """,
                (gid, sid, _now_str()),
            )
    for item in list_goal_skills(gid):
        if item["skill_id"] == sid:
            return item
    raise SkillNotFoundError("绑定 Skill 失败，请稍后重试。")  # pragma: no cover - 写入后必然可读


def unbind_goal_skill(goal_id: int, skill_id: int) -> bool:
    """仅解绑目标与 Skill 的关系，绝不删除 Skill 本体；未绑定返回 False。"""
    gid = _to_int(goal_id)
    sid = _to_int(skill_id)
    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM study_goals WHERE id = ?", (gid,)).fetchone() is None:
            raise SkillNotFoundError("该学习目标不存在，可能已被删除。")
        cursor = conn.execute(
            "DELETE FROM goal_skill_bindings WHERE goal_id = ? AND skill_id = ?", (gid, sid)
        )
        return cursor.rowcount > 0


def get_all_skills() -> list[dict[str, Any]]:
    """取技能库全部记录（用于本地数据一键导出）。"""
    return list_skills()


def get_all_goal_skill_bindings() -> list[dict[str, Any]]:
    """取全部目标-Skill 绑定行（用于本地数据一键导出）。"""
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM goal_skill_bindings ORDER BY id ASC").fetchall()
    return [
        {
            "id": _to_int(row["id"]),
            "goal_id": _to_int(row["goal_id"]),
            "skill_id": _to_int(row["skill_id"]),
            "enabled": bool(row["enabled"]),
            "created_at": str(row["created_at"] or ""),
        }
        for row in rows
    ]


# --------------------------------------------------------------------------------------
# 十五、Phase 3 · 学习舱资料库（study_resources）与时间戳/页码笔记（resource_notes）
# --------------------------------------------------------------------------------------

RESOURCE_TYPES = ("video", "pdf", "web")
NOTE_ANCHOR_TYPES = ("time", "page", "web", "general")

# 一次性左连接目标表并用相关子查询统计笔记条数，彻底避免列表查询 N+1
_RESOURCE_SELECT = """
SELECT r.*, g.title AS goal_title, g.color AS goal_color,
       (SELECT COUNT(*) FROM resource_notes n WHERE n.resource_id = r.id) AS note_count
FROM study_resources r
LEFT JOIN study_goals g ON r.goal_id = g.id
"""


def _to_float(value: Any, default: float = 0.0) -> float:
    """宽松转浮点数，失败返回默认值（进度/时长/页码统一用 REAL 存储）。"""
    try:
        return float(value) if value is not None else default
    except (TypeError, ValueError):
        return default


def _local_file_exists(raw_path: Any) -> bool:
    """轻量探测本地文件是否仍在原位置（网页资料不落盘，恒为 True）。"""
    text = _clean_text(raw_path)
    if not text:
        return False
    try:
        return Path(text).is_file()
    except OSError:
        return False


def _row_to_resource(row: sqlite3.Row) -> dict[str, Any]:
    """把 study_resources 行转成接口友好字典（含目标标题/色标、笔记数与文件存在性）。"""
    goal_id = row["goal_id"]
    resource_type = str(row["resource_type"] or "video")
    source_path = str(row["source_path"] or "")
    subtitle_path = str(row["subtitle_path"] or "")
    last_opened = row["last_opened_at"]
    return {
        "id": _to_int(row["id"]),
        "goal_id": _to_int(goal_id) if goal_id is not None else None,
        "goal_title": _clean_text(_row_get(row, "goal_title")),
        "goal_color": _clean_text(_row_get(row, "goal_color")),
        "resource_type": resource_type,
        "title": str(row["title"] or ""),
        "source_path": source_path,
        "subtitle_path": subtitle_path,
        "progress_value": _to_float(row["progress_value"]),
        "total_value": _to_float(row["total_value"]),
        "purify_css": str(row["purify_css"] or ""),
        "file_exists": True if resource_type == "web" else _local_file_exists(source_path),
        "has_subtitle": bool(
            resource_type == "video" and subtitle_path and _local_file_exists(subtitle_path)
        ),
        "note_count": _to_int(_row_get(row, "note_count")),
        "last_opened_at": str(last_opened) if last_opened else None,
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


def list_resources(resource_type: str | None = None, goal_id: int | None = None) -> list[dict[str, Any]]:
    """按类型/目标筛选资料，排序 `COALESCE(last_opened_at, updated_at) DESC, id DESC`。"""
    clauses: list[str] = []
    params: list[Any] = []
    if resource_type in RESOURCE_TYPES:
        clauses.append("r.resource_type = ?")
        params.append(resource_type)
    if goal_id is not None:
        clauses.append("r.goal_id = ?")
        params.append(_to_int(goal_id))
    sql = _RESOURCE_SELECT
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY COALESCE(r.last_opened_at, r.updated_at) DESC, r.id DESC"
    with get_connection() as conn:
        rows = conn.execute(sql, tuple(params)).fetchall()
    return [_row_to_resource(row) for row in rows]


def get_resource(resource_id: int) -> dict[str, Any] | None:
    """按 id 读取单个资料（含聚合字段），不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute(f"{_RESOURCE_SELECT} WHERE r.id = ?", (_to_int(resource_id),)).fetchone()
    return _row_to_resource(row) if row else None


def find_resource_by_source(resource_type: str, source_path: str) -> dict[str, Any] | None:
    """按 `(resource_type, source_path)` 查重（路径大小写不敏感，避免重复添加同一门课）。"""
    with get_connection() as conn:
        row = conn.execute(
            f"{_RESOURCE_SELECT} WHERE r.resource_type = ? AND r.source_path = ? COLLATE NOCASE "
            "ORDER BY r.id ASC LIMIT 1",
            (str(resource_type), str(source_path)),
        ).fetchone()
    return _row_to_resource(row) if row else None


def create_resource(
    resource_type: str,
    title: str,
    source_path: str,
    goal_id: int | None = None,
    subtitle_path: str = "",
    progress_value: float = 0.0,
    total_value: float = 0.0,
    purify_css: str = "",
    last_opened_at: str | None = None,
) -> int:
    """登记一条学习资料并返回 id（`last_opened_at` 默认与创建时间一致）。"""
    now = _now_str()
    opened = _clean_text(last_opened_at, now)
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO study_resources
                (goal_id, resource_type, title, source_path, subtitle_path,
                 progress_value, total_value, purify_css, last_opened_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _to_int(goal_id) if goal_id is not None else None,
                resource_type if resource_type in RESOURCE_TYPES else "video",
                _clean_text(title)[:120],
                str(source_path or "").strip()[:1000],
                _clean_text(subtitle_path)[:1000],
                max(_to_float(progress_value), 0.0),
                max(_to_float(total_value), 0.0),
                str(purify_css or ""),
                opened,
                now,
                now,
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def update_resource(resource_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新资料并刷新 `updated_at`；`goal_id` 传 None 表示解绑目标，不存在返回 None。"""
    allowed = (
        "goal_id",
        "title",
        "source_path",
        "subtitle_path",
        "purify_css",
        "progress_value",
        "total_value",
        "last_opened_at",
    )
    sets: list[str] = []
    params: list[Any] = []
    for key in allowed:
        if key in fields:
            sets.append(f"{key} = ?")
            params.append(None if fields[key] is None else fields[key])
    sets.append("updated_at = ?")
    params.append(_now_str())
    params.append(_to_int(resource_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE study_resources SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
    return get_resource(resource_id)


def touch_resource(resource_id: int) -> dict[str, Any] | None:
    """只刷新最近打开时间（重复登记同一门课时保命），不存在返回 None。"""
    return update_resource(resource_id, {"last_opened_at": _now_str()})


def delete_resource(resource_id: int) -> bool:
    """单事务删除资料书签及其名下全部笔记。

    数据保护铁律：**绝不删除用户硬盘上的原始视频 / PDF 文件**，只清数据库记录。
    """
    rid = _to_int(resource_id)
    with get_connection(write=True) as conn:
        if conn.execute("SELECT 1 FROM study_resources WHERE id = ?", (rid,)).fetchone() is None:
            return False
        conn.execute("DELETE FROM resource_notes WHERE resource_id = ?", (rid,))
        conn.execute("DELETE FROM study_resources WHERE id = ?", (rid,))
    return True


# ---- 时间戳 / 页码笔记 ----

def _row_to_resource_note(row: sqlite3.Row) -> dict[str, Any]:
    """把 resource_notes 行转成接口友好字典（空锚点标签由服务层兜底格式化）。"""
    goal_id = row["goal_id"]
    return {
        "id": _to_int(row["id"]),
        "resource_id": _to_int(row["resource_id"]),
        "goal_id": _to_int(goal_id) if goal_id is not None else None,
        "anchor_type": str(row["anchor_type"] or "time"),
        "anchor_value": _to_float(row["anchor_value"]),
        "anchor_label": str(row["anchor_label"] or ""),
        "content": str(row["content"] or ""),
        "quote_text": str(row["quote_text"] or ""),
        "created_at": str(row["created_at"] or ""),
        "updated_at": str(row["updated_at"] or ""),
    }


def list_resource_notes(resource_id: int) -> list[dict[str, Any]]:
    """按 `anchor_value ASC, id ASC` 返回某资料的全部笔记（点笔记秒回原锚点）。"""
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM resource_notes WHERE resource_id = ? ORDER BY anchor_value ASC, id ASC",
            (_to_int(resource_id),),
        ).fetchall()
    return [_row_to_resource_note(row) for row in rows]


def get_resource_note(note_id: int) -> dict[str, Any] | None:
    """按 id 读取单条资料笔记，不存在返回 None。"""
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM resource_notes WHERE id = ?", (_to_int(note_id),)).fetchone()
    return _row_to_resource_note(row) if row else None


def create_resource_note(
    resource_id: int,
    content: str,
    anchor_type: str = "time",
    anchor_value: float = 0.0,
    anchor_label: str = "",
    quote_text: str = "",
    goal_id: int | None = None,
) -> int:
    """新建一条资料笔记并返回 id（`goal_id` 由服务层自动继承资料当前归属）。"""
    now = _now_str()
    with get_connection(write=True) as conn:
        cursor = conn.execute(
            """
            INSERT INTO resource_notes
                (resource_id, goal_id, anchor_type, anchor_value, anchor_label,
                 content, quote_text, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _to_int(resource_id),
                _to_int(goal_id) if goal_id is not None else None,
                anchor_type if anchor_type in NOTE_ANCHOR_TYPES else "general",
                max(_to_float(anchor_value), 0.0),
                _clean_text(anchor_label)[:60],
                str(content or "").strip()[:3000],
                str(quote_text or "").strip()[:1000],
                now,
                now,
            ),
        )
        return int(cursor.lastrowid) if cursor.lastrowid is not None else 0


def update_resource_note(note_id: int, fields: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新笔记正文/锚点/摘录并刷新 `updated_at`；不存在返回 None。"""
    allowed = ("content", "anchor_value", "anchor_label", "quote_text")
    sets: list[str] = []
    params: list[Any] = []
    for key in allowed:
        if key in fields:
            sets.append(f"{key} = ?")
            params.append(fields[key])
    if not sets:
        return get_resource_note(note_id)
    sets.append("updated_at = ?")
    params.append(_now_str())
    params.append(_to_int(note_id))
    with get_connection(write=True) as conn:
        cursor = conn.execute(f"UPDATE resource_notes SET {', '.join(sets)} WHERE id = ?", tuple(params))
        if cursor.rowcount == 0:
            return None
    return get_resource_note(note_id)


def delete_resource_note(note_id: int) -> bool:
    """删除单条笔记；不存在返回 False（资料本体与磁盘文件不受影响）。"""
    with get_connection(write=True) as conn:
        cursor = conn.execute("DELETE FROM resource_notes WHERE id = ?", (_to_int(note_id),))
        return cursor.rowcount > 0


def get_all_resources() -> list[dict[str, Any]]:
    """取全部资料（用于本地数据一键导出，按 id 升序稳定输出）。"""
    with get_connection() as conn:
        rows = conn.execute(f"{_RESOURCE_SELECT} ORDER BY r.id ASC").fetchall()
    return [_row_to_resource(row) for row in rows]


def get_all_resource_notes() -> list[dict[str, Any]]:
    """取全部资料笔记（用于本地数据一键导出，按 id 升序稳定输出）。"""
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM resource_notes ORDER BY id ASC").fetchall()
    return [_row_to_resource_note(row) for row in rows]


if __name__ == "__main__":
    info = init_db()
    summary = get_home_summary()
    print(f"DB OK: {info['db_path']} | focus_sessions={info['focus_sessions_count']} | streak={summary['streak_days']}")
