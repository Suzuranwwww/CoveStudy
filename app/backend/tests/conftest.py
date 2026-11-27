"""pytest 公共夹具：强制把数据库指向临时目录，绝不触碰真实 `data/ai_study.db`。"""

from __future__ import annotations

import sys
import tempfile
import uuid
from pathlib import Path

import pytest

# backend/tests/conftest.py -> parents[2] 即 02_AI_Copilot_App/，保证可 import backend.*
APP_DIR = Path(__file__).resolve().parents[2]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))


def pytest_configure(config: pytest.Config) -> None:
    """把本次会话的临时目录固定到系统临时区下的唯一路径。

    pytest 默认会在 `pytest-of-<用户>/` 内轮转编号目录，并在新会话开始时批量清理
    历史临时目录；部分带安全删除守卫的环境会拦截这种批量删除，导致测试进程异常退出。
    改用每次唯一的临时目录后，测试仍然 100% 隔离（红线 `T-05`），且不再触发批量删除。
    """
    if config.option.basetemp:
        return
    target = Path(tempfile.gettempdir()) / "ai_study_pytest" / f"run_{uuid.uuid4().hex[:12]}"
    target.parent.mkdir(parents=True, exist_ok=True)
    config.option.basetemp = str(target)


@pytest.fixture(autouse=True)
def isolated_db(tmp_path, monkeypatch) -> Path:
    """每个测试用例独立一个临时 SQLite 文件（红线 `T-05`）。"""
    db_path = tmp_path / "ai_study_test.db"
    monkeypatch.setenv("AI_STUDY_DB_PATH", str(db_path))
    monkeypatch.delenv("AI_STUDY_DATA_DIR", raising=False)
    return db_path


@pytest.fixture()
def client(isolated_db: Path):
    """创建隔离数据库下的测试客户端（含 lifespan 启动初始化）。"""
    from fastapi.testclient import TestClient

    from backend.main import create_app

    with TestClient(create_app()) as test_client:
        yield test_client


@pytest.fixture()
def db():
    """直接暴露数据底座模块，便于构造边界数据。"""
    from backend.core import db_manager

    return db_manager
