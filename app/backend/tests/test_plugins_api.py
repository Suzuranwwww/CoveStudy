"""Phase 3 · T3.3a 开源 MOD 插件生态接口单测。

隔离铁律（红线 `T-05`）：每个用例都用 `monkeypatch` 把 `AI_STUDY_DB_PATH` 与
`AI_STUDY_DATA_DIR` 指向 `tmp_path`，**绝不触碰真实 `app/data/ai_study.db` 与 `app/data/plugins/`**。
"""

from __future__ import annotations

import io
import json
import re
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

MAX_STORAGE_BYTES = 2 * 1024 * 1024
MAX_ZIP_BYTES = 5 * 1024 * 1024


# --------------------------------------------------------------------------------------
# 夹具与构造工具
# --------------------------------------------------------------------------------------

@pytest.fixture()
def env(tmp_path, monkeypatch, isolated_db):
    """临时数据目录 + 临时库 + 测试客户端（lifespan 已创建 `data/plugins`）。"""
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("AI_STUDY_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AI_STUDY_DB_PATH", str(data_dir / "ai_study.db"))

    from fastapi.testclient import TestClient

    from backend.core import db_manager
    from backend.main import create_app
    from backend.services import plugin_service

    with TestClient(create_app()) as client:
        yield SimpleNamespace(
            client=client,
            tmp_path=tmp_path,
            data_dir=data_dir,
            plugins_dir=data_dir / "plugins",
            db=db_manager,
            service=plugin_service,
        )


def _manifest(mod_id: str, **overrides) -> dict:
    data = {
        "id": mod_id,
        "name": "测试 MOD",
        "version": "1.0.0",
        "description": "单元测试用的最小清单",
        "author": "社区贡献者",
        "entry": "index.html",
        "icon": "puzzle",
        "permissions": ["theme", "storage"],
    }
    data.update(overrides)
    return data


def _write_mod(root: Path, dir_name: str, manifest=None, files: dict | None = None) -> Path:
    """在用户 MOD 目录里手工铺一个目录（用于构造损坏目录等边界场景）。"""
    mod_dir = root / dir_name
    mod_dir.mkdir(parents=True, exist_ok=True)
    if manifest is not None:
        text = manifest if isinstance(manifest, str) else json.dumps(manifest, ensure_ascii=False)
        (mod_dir / "manifest.json").write_text(text, encoding="utf-8")
    for rel_path, content in (files or {}).items():
        target = mod_dir / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    return mod_dir


def _make_zip(entries: dict[str, bytes | str]) -> bytes:
    """构造内存 ZIP（普通文件模式，供导入用例使用）。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, payload in entries.items():
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            data = payload.encode("utf-8") if isinstance(payload, str) else payload
            archive.writestr(info, data)
    return buffer.getvalue()


def _post_zip(env, payload: bytes, *, enable: bool = True, overwrite: bool = False, name: str = "mod.zip"):
    return env.client.post(
        "/api/plugins/import-zip",
        params={"enable": str(enable).lower(), "overwrite": str(overwrite).lower()},
        files={"file": (name, payload, "application/zip")},
    )


def _temp_leftovers(env) -> list[str]:
    return [item.name for item in env.plugins_dir.iterdir() if item.name.startswith(".tmp-import-")]


# --------------------------------------------------------------------------------------
# 一、列表与内置示例
# --------------------------------------------------------------------------------------

def test_list_plugins_empty_dir_with_bundled_sample(env):
    """空目录返回空列表 + 内置示例（installed=False），且响应零本机绝对路径。"""
    resp = env.client.get("/api/plugins")
    assert resp.status_code == 200
    body = resp.json()

    assert body["plugins_dir_label"] == "data/plugins"
    assert body["plugins"] == []
    samples = {item["id"]: item for item in body["bundled_samples"]}
    assert "official-flashcards" in samples
    sample = samples["official-flashcards"]
    assert sample["name"] == "闪卡复盘"
    # 兼容性断言：下一棒 T3.3d 会把官方示例升到 2.0.0 + 8 项权限，此处只校验语义不锁死数量
    assert sample["version"]
    assert {
        "theme",
        "storage",
        "read:goals",
        "read:reflections",
        "read:notes",
        "write:toast",
    }.issubset(set(sample["permissions"]))
    assert sample["installed"] is False

    raw = resp.text
    assert str(env.data_dir) not in raw
    assert str(env.tmp_path) not in raw
    assert re.search(r"[A-Za-z]:" + r"[\\/]", raw) is None


def test_install_sample_enabled_by_default(env):
    """一键安装官方示例：默认启用、写入 enabled_ids、文件真实落地。"""
    resp = env.client.post("/api/plugins/install-sample", json={})
    assert resp.status_code == 200, resp.text
    info = resp.json()
    assert info["id"] == "official-flashcards"
    assert info["valid"] is True
    assert info["enabled"] is True
    assert info["is_bundled_sample"] is True
    assert info["entry_url"] == "/api/plugins/official-flashcards/assets/index.html"
    assert info["icon"] == "layers"
    assert info["file_count"] >= 2
    assert info["size_kb"] > 0

    mod_dir = env.plugins_dir / "official-flashcards"
    assert (mod_dir / "manifest.json").is_file()
    assert (mod_dir / "index.html").is_file()
    assert json.loads(env.db.get_setting("plugins.enabled_ids", "")) == ["official-flashcards"]

    listed = env.client.get("/api/plugins").json()
    assert [item["id"] for item in listed["plugins"]] == ["official-flashcards"]
    assert listed["plugins"][0]["enabled"] is True
    assert listed["bundled_samples"][0]["installed"] is True


def test_install_sample_conflict_then_overwrite(env):
    """重复安装不覆盖返回 409；overwrite=true 覆盖成功。"""
    assert env.client.post("/api/plugins/install-sample", json={}).status_code == 200

    conflict = env.client.post("/api/plugins/install-sample", json={"overwrite": False})
    assert conflict.status_code == 409
    assert "已安装" in conflict.json()["detail"]

    again = env.client.post("/api/plugins/install-sample", json={"overwrite": True, "enable": False})
    assert again.status_code == 200
    assert again.json()["enabled"] is False
    assert json.loads(env.db.get_setting("plugins.enabled_ids", "") or "[]") == []


def test_install_sample_missing_and_illegal_id(env):
    """示例不存在 404；非法 sample_id 400 中文提示。"""
    missing = env.client.post("/api/plugins/install-sample", json={"sample_id": "not-a-sample"})
    assert missing.status_code == 404
    assert "未找到" in missing.json()["detail"]

    illegal = env.client.post("/api/plugins/install-sample", json={"sample_id": "Bad_ID"})
    assert illegal.status_code == 400
    assert "不合法" in illegal.json()["detail"]


# --------------------------------------------------------------------------------------
# 二、损坏目录容错
# --------------------------------------------------------------------------------------

def test_broken_dirs_never_500_and_cannot_enable(env):
    """缺清单 / JSON 损坏 / id 与目录名不符 / 未知权限 / 入口缺失 → valid=false 且禁止启用。"""
    _write_mod(env.plugins_dir, "missing-manifest", manifest=None, files={"index.html": "<p>x</p>"})
    _write_mod(env.plugins_dir, "broken-json", manifest="{ not json", files={"index.html": "<p>x</p>"})
    _write_mod(env.plugins_dir, "id-mismatch", _manifest("another-mod"), {"index.html": "<p>x</p>"})
    _write_mod(
        env.plugins_dir,
        "unknown-permission",
        _manifest("unknown-permission", permissions=["theme", "admin"]),
        {"index.html": "<p>x</p>"},
    )
    _write_mod(env.plugins_dir, "missing-entry", manifest=_manifest("missing-entry"))

    resp = env.client.get("/api/plugins")
    assert resp.status_code == 200
    plugins = {item["id"]: item for item in resp.json()["plugins"]}
    assert set(plugins) == {"missing-manifest", "broken-json", "id-mismatch", "unknown-permission", "missing-entry"}
    for mod_id, item in plugins.items():
        assert item["valid"] is False, mod_id
        assert item["enabled"] is False, mod_id
        assert item["error"], mod_id
        assert item["entry_url"] == "", mod_id

    assert "manifest.json" in plugins["missing-manifest"]["error"]
    assert "JSON" in plugins["broken-json"]["error"]
    assert "目录名" in plugins["id-mismatch"]["error"]
    assert "admin" in plugins["unknown-permission"]["error"]
    assert "index.html" in plugins["missing-entry"]["error"]

    for mod_id in plugins:
        enable = env.client.put(f"/api/plugins/{mod_id}/enabled", json={"enabled": True})
        assert enable.status_code == 400, mod_id
        assert "无法启用" in enable.json()["detail"]

    detail = env.client.get("/api/plugins/id-mismatch")
    assert detail.status_code == 200
    assert detail.json()["valid"] is False


def test_single_plugin_detail_404_and_illegal_id(env):
    """未安装 404；非法 id 400。"""
    assert env.client.get("/api/plugins/ghost-mod").status_code == 404
    assert env.client.get("/api/plugins/home").status_code == 400


# --------------------------------------------------------------------------------------
# 三、启停 / 卸载 / 隔离存储
# --------------------------------------------------------------------------------------

def test_enable_toggle_persists(env):
    """启停切换持久化到 app_settings，并影响列表排序与状态。"""
    install = env.client.post("/api/plugins/install-sample", json={"enable": False})
    assert install.status_code == 200
    assert install.json()["enabled"] is False

    on = env.client.put("/api/plugins/official-flashcards/enabled", json={"enabled": True})
    assert on.status_code == 200
    assert on.json()["enabled"] is True
    assert json.loads(env.db.get_setting("plugins.enabled_ids", "")) == ["official-flashcards"]
    assert env.client.get("/api/plugins").json()["plugins"][0]["enabled"] is True

    off = env.client.put("/api/plugins/official-flashcards/enabled", json={"enabled": False})
    assert off.status_code == 200
    assert off.json()["enabled"] is False
    assert json.loads(env.db.get_setting("plugins.enabled_ids", "") or "[]") == []


def test_delete_keeps_storage_and_never_touches_bundled(env):
    """卸载默认保留隔离存储；clear_storage=True 才清空；内置模板目录永不受影响。"""
    assert env.client.post("/api/plugins/install-sample", json={}).status_code == 200
    assert env.client.put("/api/plugins/official-flashcards/storage", json={"data": {"streak": 3}}).status_code == 200

    deleted = env.client.delete("/api/plugins/official-flashcards")
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "id": "official-flashcards", "cleared_storage": False}
    assert not (env.plugins_dir / "official-flashcards").exists()
    assert (env.service.BUNDLED_DIR / "official-flashcards" / "manifest.json").is_file()
    assert json.loads(env.db.get_setting("plugins.enabled_ids", "") or "[]") == []
    assert env.db.get_setting("plugins.storage.official-flashcards", "") != ""
    assert env.client.get("/api/plugins/official-flashcards/storage").status_code == 404

    assert env.client.post("/api/plugins/install-sample", json={}).status_code == 200
    kept = env.client.get("/api/plugins/official-flashcards/storage")
    assert kept.status_code == 200
    assert kept.json()["data"] == {"streak": 3}

    cleared = env.client.delete("/api/plugins/official-flashcards", params={"clear_storage": "true"})
    assert cleared.status_code == 200
    assert cleared.json()["cleared_storage"] is True
    assert env.db.get_setting("plugins.storage.official-flashcards", "") == ""
    assert (env.service.BUNDLED_DIR / "official-flashcards" / "index.html").is_file()

    assert env.client.post("/api/plugins/install-sample", json={}).status_code == 200
    assert env.client.get("/api/plugins/official-flashcards/storage").json()["data"] == {}


def test_storage_read_write_and_limits(env):
    """未启用写入 403；正常读写；超过 2 MB 返回 400；未安装 404。"""
    assert env.client.post("/api/plugins/install-sample", json={"enable": False}).status_code == 200

    blocked = env.client.put("/api/plugins/official-flashcards/storage", json={"data": {"a": 1}})
    assert blocked.status_code == 403
    assert "启用" in blocked.json()["detail"]

    assert env.client.put("/api/plugins/official-flashcards/enabled", json={"enabled": True}).status_code == 200
    saved = env.client.put(
        "/api/plugins/official-flashcards/storage",
        json={"data": {"deck": [{"q": "什么是间隔重复", "a": "按遗忘曲线排期"}]}},
    )
    assert saved.status_code == 200
    assert saved.json()["size_bytes"] > 0
    assert saved.json()["data"]["deck"][0]["q"] == "什么是间隔重复"

    fetched = env.client.get("/api/plugins/official-flashcards/storage")
    assert fetched.status_code == 200
    assert fetched.json()["mod_id"] == "official-flashcards"
    assert fetched.json()["data"] == saved.json()["data"]

    # SDK v1.1 扩容实证：接近 2 MB 的原子闪卡数据可正常落盘并原样读回
    near_limit_chars = MAX_STORAGE_BYTES - 64
    big_deck = env.client.put(
        "/api/plugins/official-flashcards/storage",
        json={"data": {"blob": "x" * near_limit_chars}},
    )
    assert big_deck.status_code == 200, big_deck.text
    assert MAX_STORAGE_BYTES - 128 < big_deck.json()["size_bytes"] <= MAX_STORAGE_BYTES
    reloaded = env.client.get("/api/plugins/official-flashcards/storage")
    assert reloaded.status_code == 200
    assert len(reloaded.json()["data"]["blob"]) == near_limit_chars
    assert reloaded.json()["size_bytes"] == big_deck.json()["size_bytes"]

    too_big = env.client.put(
        "/api/plugins/official-flashcards/storage",
        json={"data": {"blob": "x" * (MAX_STORAGE_BYTES + 1024)}},
    )
    assert too_big.status_code == 400
    assert "2 MB" in too_big.json()["detail"]

    # 超限写入被拒后，原有接近 2 MB 的数据必须完好保留（绝不误清空）
    assert len(env.client.get("/api/plugins/official-flashcards/storage").json()["data"]["blob"]) == near_limit_chars

    assert env.client.get("/api/plugins/ghost-mod/storage").status_code == 404
    assert env.client.put("/api/plugins/ghost-mod/storage", json={"data": {}}).status_code == 404


def test_sdk_v1_1_permissions_whitelist(env):
    """`clipboard:write` 与 `ai:flashcards` 为合法权限（共 8 项），未知权限仍严格拒收。"""
    service = env.service
    assert len(service.ALLOWED_PERMISSIONS) == 8
    assert "clipboard:write" in service.ALLOWED_PERMISSIONS
    assert "ai:flashcards" in service.ALLOWED_PERMISSIONS

    _write_mod(
        env.plugins_dir,
        "v11-mod",
        _manifest("v11-mod", permissions=["theme", "storage", "clipboard:write", "ai:flashcards"]),
        {"index.html": "<p>v1.1</p>"},
    )
    info = env.client.get("/api/plugins/v11-mod").json()
    assert info["valid"] is True
    assert info["permissions"] == ["theme", "storage", "clipboard:write", "ai:flashcards"]

    enable = env.client.put("/api/plugins/v11-mod/enabled", json={"enabled": True})
    assert enable.status_code == 200
    assert enable.json()["enabled"] is True

    _write_mod(
        env.plugins_dir,
        "admin-mod",
        _manifest("admin-mod", permissions=["theme", "admin"]),
        {"index.html": "<p>x</p>"},
    )
    rejected = env.client.get("/api/plugins/admin-mod").json()
    assert rejected["valid"] is False
    assert "admin" in rejected["error"]
    assert "clipboard:write" in rejected["error"]
    assert "ai:flashcards" in rejected["error"]


# --------------------------------------------------------------------------------------
# 四、沙箱静态资产托管
# --------------------------------------------------------------------------------------

def test_asset_serving_headers_and_mime(env):
    """已启用 MOD 资产 200，CSP / CORS / nosniff / no-store 全量校验，MIME 补齐。"""
    assert env.client.post("/api/plugins/install-sample", json={}).status_code == 200
    mod_dir = env.plugins_dir / "official-flashcards"
    (mod_dir / "mod.js").write_text("export const version = 1;", encoding="utf-8")
    (mod_dir / "theme.css").write_text("body { margin: 0; }", encoding="utf-8")
    (mod_dir / "logo.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")

    page = env.client.get("/api/plugins/official-flashcards/assets/index.html")
    assert page.status_code == 200
    assert page.headers["content-type"].startswith("text/html")
    csp = page.headers["content-security-policy"]
    assert "default-src 'none'" in csp
    assert "connect-src 'none'" in csp
    assert "object-src 'none'" in csp
    assert "base-uri 'none'" in csp
    assert "form-action 'none'" in csp
    assert "/api/plugins/official-flashcards/assets/" in csp
    assert "frame-ancestors" in csp
    script_directive = next(part.strip() for part in csp.split(";") if part.strip().startswith("script-src "))
    assert "data:" not in script_directive and "blob:" not in script_directive
    assert page.headers["access-control-allow-origin"] == "*"
    assert page.headers["x-content-type-options"] == "nosniff"
    assert page.headers["cache-control"] == "no-store"

    script = env.client.get("/api/plugins/official-flashcards/assets/mod.js")
    assert script.status_code == 200
    assert script.headers["content-type"].startswith("text/javascript")
    assert script.headers["access-control-allow-origin"] == "*"

    assert env.client.get("/api/plugins/official-flashcards/assets/theme.css").headers["content-type"].startswith("text/css")
    assert env.client.get("/api/plugins/official-flashcards/assets/logo.svg").headers["content-type"].startswith("image/svg+xml")


def test_asset_blocked_states(env):
    """未安装 404 / 未启用 403 / 清单无效 400 / 后缀非白名单 403 / 穿越 403或404 / 缺失 404。"""
    assert env.client.get("/api/plugins/ghost-mod/assets/index.html").status_code == 404

    assert env.client.post("/api/plugins/install-sample", json={"enable": False}).status_code == 200
    disabled = env.client.get("/api/plugins/official-flashcards/assets/index.html")
    assert disabled.status_code == 403
    assert "启用" in disabled.json()["detail"]

    _write_mod(env.plugins_dir, "broken-mod", manifest="{", files={"index.html": "<p>x</p>"})
    invalid = env.client.get("/api/plugins/broken-mod/assets/index.html")
    assert invalid.status_code == 400
    assert "清单" in invalid.json()["detail"]

    assert env.client.put("/api/plugins/official-flashcards/enabled", json={"enabled": True}).status_code == 200
    assert env.client.get("/api/plugins/official-flashcards/assets/hack.py").status_code == 403
    assert env.client.get("/api/plugins/official-flashcards/assets/missing.html").status_code == 404

    traverse = env.client.get("/api/plugins/official-flashcards/assets/..%2F..%2Fevil.txt")
    assert traverse.status_code in (403, 404)
    backslash = env.client.get("/api/plugins/official-flashcards/assets/..%5Cevil.txt")
    assert backslash.status_code == 403


# --------------------------------------------------------------------------------------
# 五、`.zip` 安全导入
# --------------------------------------------------------------------------------------

def test_import_zip_flat_root(env):
    """平铺根（manifest.json 在顶层）导入成功并默认启用。"""
    payload = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("flat-mod", name="平铺包"), ensure_ascii=False),
            "index.html": "<!DOCTYPE html><p>flat</p>",
            "assets/app.js": "export const ok = true;",
        }
    )
    resp = _post_zip(env, payload)
    assert resp.status_code == 200, resp.text
    info = resp.json()
    assert info["id"] == "flat-mod"
    assert info["enabled"] is True
    assert info["file_count"] == 3
    assert (env.plugins_dir / "flat-mod" / "assets" / "app.js").is_file()
    assert _temp_leftovers(env) == []


def test_import_zip_wrapped_dir_with_junk(env):
    """单层包裹目录可用，`__MACOSX/` 与 `.DS_Store` 静默忽略。"""
    payload = _make_zip(
        {
            "my-mod-main/manifest.json": json.dumps(_manifest("wrapped-mod"), ensure_ascii=False),
            "my-mod-main/index.html": "<!DOCTYPE html><p>wrapped</p>",
            "__MACOSX/my-mod-main/._manifest.json": b"junk",
            "my-mod-main/.DS_Store": b"junk",
            "my-mod-main/Thumbs.db": b"junk",
        }
    )
    resp = _post_zip(env, payload)
    assert resp.status_code == 200, resp.text
    assert resp.json()["id"] == "wrapped-mod"
    assert not (env.plugins_dir / "wrapped-mod" / ".DS_Store").exists()
    assert _temp_leftovers(env) == []


def test_import_zip_conflict_and_overwrite(env):
    """同 ID 冲突 409 且不破坏已有文件；overwrite=true 覆盖成功。"""
    first = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("dup-mod"), ensure_ascii=False),
            "index.html": "<p>v1</p>",
        }
    )
    assert _post_zip(env, first).status_code == 200
    kept = (env.plugins_dir / "dup-mod" / "index.html").read_text(encoding="utf-8")
    assert "v1" in kept

    conflict = _post_zip(env, first)
    assert conflict.status_code == 409
    assert "已安装" in conflict.json()["detail"]
    assert "v1" in (env.plugins_dir / "dup-mod" / "index.html").read_text(encoding="utf-8")
    assert _temp_leftovers(env) == []

    second = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("dup-mod", version="2.0.0"), ensure_ascii=False),
            "index.html": "<p>v2</p>",
        }
    )
    replaced = _post_zip(env, second, overwrite=True)
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["version"] == "2.0.0"
    assert "v2" in (env.plugins_dir / "dup-mod" / "index.html").read_text(encoding="utf-8")


def test_import_zip_rejects_zipslip(env):
    """`../` 越界条目直接拒收，且不留垃圾目录。"""
    payload = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("slip-mod"), ensure_ascii=False),
            "index.html": "<p>x</p>",
            "../../evil.txt": "pwned",
        }
    )
    resp = _post_zip(env, payload)
    assert resp.status_code == 400
    assert "越界" in resp.json()["detail"]
    assert not (env.plugins_dir / "slip-mod").exists()
    assert _temp_leftovers(env) == []
    assert not (env.data_dir.parent / "evil.txt").exists()


@pytest.mark.parametrize("bad_name", ["hack.py", "run.exe", "setup.bat", "boot.cmd", "shell.ps1", "hook.sh", "lib.dll"])
def test_import_zip_rejects_executables(env, bad_name):
    """可执行 / 脚本文件一律拒收并给出中文提示。"""
    payload = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("evil-mod"), ensure_ascii=False),
            "index.html": "<p>x</p>",
            bad_name: b"payload",
        }
    )
    resp = _post_zip(env, payload)
    assert resp.status_code == 400
    assert "可执行" in resp.json()["detail"]
    assert not (env.plugins_dir / "evil-mod").exists()
    assert _temp_leftovers(env) == []


def test_import_zip_rejects_unknown_permission(env):
    """清单含未知权限必须判失败，绝不静默忽略。"""
    payload = _make_zip(
        {
            "manifest.json": json.dumps(_manifest("perm-mod", permissions=["theme", "root"]), ensure_ascii=False),
            "index.html": "<p>x</p>",
        }
    )
    resp = _post_zip(env, payload)
    assert resp.status_code == 400
    assert "root" in resp.json()["detail"]
    assert not (env.plugins_dir / "perm-mod").exists()
    assert _temp_leftovers(env) == []


def test_import_zip_rejects_oversize_and_broken(env):
    """超过 5 MB 与畸形 ZIP 均被拒，且不产生垃圾目录。"""
    too_big = _post_zip(env, b"0" * (MAX_ZIP_BYTES + 1))
    assert too_big.status_code == 400
    assert "5 MB" in too_big.json()["detail"]

    broken = _post_zip(env, b"this is definitely not a zip archive")
    assert broken.status_code == 400
    assert "ZIP" in broken.json()["detail"]

    empty = _post_zip(env, b"")
    assert empty.status_code == 400
    assert _temp_leftovers(env) == []


def test_import_zip_requires_manifest(env):
    """缺少 manifest.json 或存在多顶层目录时给出中文引导。"""
    no_manifest = _make_zip({"index.html": "<p>x</p>"})
    resp = _post_zip(env, no_manifest)
    assert resp.status_code == 400
    assert "manifest.json" in resp.json()["detail"]

    two_roots = _make_zip(
        {
            "a/manifest.json": json.dumps(_manifest("a-mod"), ensure_ascii=False),
            "a/index.html": "<p>a</p>",
            "b/readme.md": "b",
        }
    )
    assert _post_zip(env, two_roots).status_code == 400
    assert _temp_leftovers(env) == []
