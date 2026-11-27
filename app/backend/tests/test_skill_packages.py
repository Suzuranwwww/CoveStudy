"""V2.1 · T4.1a Agent Skill 2.0 完整技能包全链路隔离测试（零公网 / 零真实磁盘污染）。

覆盖范围（严格对齐 `docs/contracts/V2_1_SKILL_PACKAGE_API.md`）：
1. 本地 `.zip` 整包预览：`is_bundle` / `references` / `commands` / `ignored_scripts` 全量回传，
   ZipSlip 条目被拦截，预览阶段绝不写盘；
2. GitHub 仓库链接优先整包拉取归档（多 Skill 仓库发现 `discovered_skills`），
   归档不可用时平滑回退 `raw.githubusercontent.com` 单文件拉取；
3. 带 `bundle_token` 建 Skill → 托管目录落盘 → `GET /api/skills/{id}/files` 与 `/files/content`
   正常读取、路径穿越 400 拦截 → 更新同步 `SKILL.md` → 删除联动清理目录；
4. `POST /api/ai/chat`：`/kaogong-xingce` 命令展开 + 轨道 A 精准预加载 `references/xingce.md`
   （确认未加载无关的 `shenlun.md`）+ 轨道 B Mock 模型发起 `read_skill_reference` 工具调用两轮闭环；
5. Mock 模型不支持 `tools` 报 400 时自动剥离 `tools` 静默重试成功。
"""

from __future__ import annotations

import io
import json
import re
import shutil
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from backend.core import db_manager
from backend.services import ai_service, skill_service

CJK_RE = re.compile(r"[\u4e00-\u9fff]")

ROOT_SKILL_MD = """---
name: 考公上岸全科导师
description: 覆盖行测、申论、时政的公务员考试全流程陪学
---

# 考公上岸全科导师

## 知识库路由表

| 参考文件 | 触发场景 |
| --- | --- |
| [references/xingce.md](references/xingce.md) | 行测政治理论、常识判断与资料分析速算 |
| [references/shenlun.md](references/shenlun.md) | 申论归纳概括、大作文写作与踩分点批改 |
| [references/shizheng.md](references/shizheng.md) | 时政热点、会议精神与政策理论 |

所有作答先给结论再给依据，严禁编造考纲以外的政策表述。
"""

XINGCE_MD = """# 行测速算与常识判断

行测数量关系优先看选项再估算，资料分析先找基期量再套公式。
"""

SHENLUN_MD = """# 申论踩点批改

申论大作文按踩分点逐条批改，先总述再分论点，最后回扣主题。
"""

SHIZHENG_MD = """# 时政热点速记

时政热点按会议精神、政策文件、领导人讲话三条线速记。
"""

XINGCE_COMMAND = """---
description: 切换到行测速算陪练模式
---
# 行测速算陪练

请以行测速算教练身份带练：$ARGUMENTS

优先查阅 references/xingce.md 的速算公式。
"""

SHENLUN_COMMAND = """---
description: 切换到申论踩点批改模式
---
# 申论踩点批改

请按踩分点逐条批改：$ARGUMENTS
"""

PLUGIN_JSON = json.dumps(
    {
        "name": "kaogong-skill",
        "displayName": "考公题库总库",
        "description": "公务员考试全科题库与陪练指令集",
    },
    ensure_ascii=False,
)


def _assert_chinese(text: str) -> None:
    """断言提示文案包含中文，避免裸抛英文堆栈。"""
    assert text and CJK_RE.search(text), f"提示不是中文：{text!r}"


def _zip_bytes(entries: dict[str, str]) -> bytes:
    """在内存中构造 ZIP 字节串（绝不落盘）。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def _kaogong_zip(prefix: str = "") -> bytes:
    """构造贴近真实 `kaogong-skill` 结构的多文件技能包（含 ZipSlip 与脚本攻击条目）。"""
    base = f"{prefix}/" if prefix else ""
    return _zip_bytes(
        {
            f"{base}.claude-plugin/plugin.json": PLUGIN_JSON,
            f"{base}skills/kaogong/SKILL.md": ROOT_SKILL_MD,
            f"{base}skills/kaogong/references/xingce.md": XINGCE_MD,
            f"{base}skills/kaogong/references/shenlun.md": SHENLUN_MD,
            f"{base}skills/kaogong/references/shizheng.md": SHIZHENG_MD,
            f"{base}skills/kaogong/commands/kaogong-xingce.md": XINGCE_COMMAND,
            f"{base}skills/kaogong/commands/kaogong-shenlun.md": SHENLUN_COMMAND,
            f"{base}skills/kaogong/scripts/evil.py": "print('hacked')",
            "../escape.md": "# 逃逸成功\n恶意越权内容",
        }
    )


def _upload_zip(client, filename: str = "kaogong.zip", payload: bytes | None = None) -> dict:
    """上传整包并返回预览结构。"""
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": (filename, payload or _kaogong_zip(), "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _install_bundle_skill(client, goal_id: int | None = None) -> dict:
    """把整包预览确认落盘为一条 Skill（可选一步绑定目标）。"""
    preview = _upload_zip(client)
    payload: dict[str, Any] = {
        "name": preview["name"],
        "description": preview["description"],
        "instructions": preview["instructions"],
        "source_type": "upload",
        "source_ref": preview["source_ref"],
        "bundle_token": preview["bundle_token"],
    }
    if goal_id is not None:
        payload["bind_goal_id"] = goal_id
    resp = client.post("/api/skills", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


# --------------------------------------------------------------------------------------
# 网络替身：整包归档走 `client.get()`，单文件 raw 走 `client.stream()`
# --------------------------------------------------------------------------------------

class _FakeResponse:
    def __init__(self, status: int, body: bytes, headers: dict | None = None) -> None:
        self.status_code = status
        self.headers = dict(headers or {})
        self.content = body or b""
        self._body = body or b""

    @property
    def is_redirect(self) -> bool:
        return self.status_code in (301, 302, 303, 307, 308) and bool(self.headers.get("location"))

    def iter_bytes(self):
        if self._body:
            yield self._body


class _StreamContext:
    def __init__(self, response: _FakeResponse) -> None:
        self._response = response

    def __enter__(self) -> _FakeResponse:
        return self._response

    def __exit__(self, *_: object) -> bool:
        return False


def _patch_http(monkeypatch, handler) -> list[str]:
    """替换 `httpx.Client`，`handler(url)` 返回 `_FakeResponse`；记录全部被请求的 URL。"""
    calls: list[str] = []

    class _Client:
        def __init__(self, *args: object, **kwargs: object) -> None:
            pass

        def __enter__(self) -> "_Client":
            return self

        def __exit__(self, *_: object) -> bool:
            return False

        def stream(self, method: str, url: str) -> _StreamContext:
            calls.append(url)
            return _StreamContext(handler(url))

        def get(self, url: str) -> _FakeResponse:
            calls.append(url)
            return handler(url)

    monkeypatch.setattr(skill_service.httpx, "Client", _Client)
    return calls


# --------------------------------------------------------------------------------------
# 一、本地 `.zip` 整包预览（只读不写盘）
# --------------------------------------------------------------------------------------

def test_upload_zip_bundle_preview_is_readonly(client):
    """整包预览回传参考文档 / 斜杠命令 / 忽略脚本，且绝不生成任何磁盘文件。"""
    preview = _upload_zip(client)

    assert preview["is_bundle"] is True
    assert preview["bundle_token"]
    assert preview["name"] == "考公上岸全科导师"
    assert preview["source_type"] == "upload"
    assert preview["source_ref"] == "kaogong.zip -> skills/kaogong/SKILL.md"
    assert len(preview["reference_files"]) == 3
    assert len(preview["commands"]) == 2
    assert preview["total_package_chars"] > 0
    assert preview["discovered_skills"] == []

    paths = {item["path"] for item in preview["reference_files"]}
    assert paths == {"references/xingce.md", "references/shenlun.md", "references/shizheng.md"}
    xingce = next(item for item in preview["reference_files"] if item["path"] == "references/xingce.md")
    assert xingce["title"] == "行测速算与常识判断"
    assert "资料分析速算" in xingce["hint"]

    assert {item["name"] for item in preview["commands"]} == {"kaogong-xingce", "kaogong-shenlun"}
    assert "skills/kaogong/scripts/evil.py" in preview["ignored_scripts"]
    assert "hacked" not in preview["instructions"]
    assert "逃逸成功" not in preview["instructions"]

    # 预览阶段零落盘：托管目录根本不存在
    assert not (db_manager.get_data_dir() / "skills").exists()
    assert client.get("/api/skills").json() == []


def test_bundle_preview_strips_github_archive_wrapper(client):
    """GitHub archive 自带的 `repo-main/` 外壳被忽略，Skill 根与参考路径保持干净。"""
    preview = _upload_zip(client, filename="kaogong-main.zip", payload=_kaogong_zip("kaogong-main"))

    assert preview["is_bundle"] is True
    assert preview["source_ref"] == "kaogong-main.zip -> kaogong-main/skills/kaogong/SKILL.md"
    assert {item["path"] for item in preview["reference_files"]} == {
        "references/xingce.md",
        "references/shenlun.md",
        "references/shizheng.md",
    }


def test_single_file_zip_still_falls_back_to_legacy_preview(client):
    """无 `SKILL.md` 的旧版单文件 ZIP 仍走原轻量解析（零破坏历史行为）。"""
    payload = _zip_bytes({"docs/README.md": "# 通用技能\n按步骤讲解。", "run.py": "print(1)"})
    resp = client.post(
        "/api/skills/parse-file", files={"file": ("legacy.zip", payload, "application/zip")}
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["is_bundle"] is False
    assert body["bundle_token"] == ""
    assert body["source_ref"] == "legacy.zip -> docs/README.md"


# --------------------------------------------------------------------------------------
# 二、GitHub 仓库整包拉取与平滑回退（全 Mock，零真实公网请求）
# --------------------------------------------------------------------------------------

def test_github_trees_api_fetches_only_skill_markdown_skipping_images(client, monkeypatch):
    """Trees API 命中时零图片、零仓库构建脚本下载，仅拉取所需 Markdown 完整包。"""
    tree_payload = json.dumps(
        {
            "truncated": False,
            "tree": [
                {"path": "assets/banner.png", "type": "blob", "size": 1_800_000},
                {"path": "assets/social-preview.png", "type": "blob", "size": 1_700_000},
                {"path": "scripts/install.sh", "type": "blob", "size": 2_600},
                {"path": "scripts/build-bundle.py", "type": "blob", "size": 7_300},
                {"path": "scripts/validate.py", "type": "blob", "size": 5_600},
                {"path": ".claude-plugin/plugin.json", "type": "blob", "size": len(PLUGIN_JSON)},
                {"path": "skills/kaogong/SKILL.md", "type": "blob", "size": len(ROOT_SKILL_MD)},
                {"path": "skills/kaogong/references/xingce.md", "type": "blob", "size": len(XINGCE_MD)},
                {"path": "commands/kaogong-xingce.md", "type": "blob", "size": len(XINGCE_COMMAND)},
            ],
        }
    ).encode("utf-8")
    raw_files = {
        ".claude-plugin/plugin.json": PLUGIN_JSON.encode("utf-8"),
        "skills/kaogong/SKILL.md": ROOT_SKILL_MD.encode("utf-8"),
        "skills/kaogong/references/xingce.md": XINGCE_MD.encode("utf-8"),
        "commands/kaogong-xingce.md": XINGCE_COMMAND.encode("utf-8"),
    }

    def handler(url: str) -> _FakeResponse:
        if "api.github.com/repos/KeWang0622/kaogong-skill/git/trees/main" in url:
            return _FakeResponse(200, tree_payload)
        for rel, content in raw_files.items():
            if url.endswith(f"/main/{rel}"):
                return _FakeResponse(200, content)
        return _FakeResponse(404, b"")

    calls = _patch_http(monkeypatch, handler)
    resp = client.post(
        "/api/skills/fetch-git",
        json={"command_or_url": "https://github.com/KeWang0622/kaogong-skill.git"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert body["is_bundle"] is True
    assert body["name"] == "考公上岸全科导师"
    assert len(body["reference_files"]) == 1
    assert len(body["commands"]) == 1
    # 仓库顶层构建脚本（非技能目录内）不再误报到 ignored_scripts
    assert body["ignored_scripts"] == []
    # 绝不拉取 PNG 大图、脚本或整包归档 ZIP
    assert not any("banner.png" in u or "social-preview.png" in u for u in calls)
    assert not any("install.sh" in u or "build-bundle.py" in u for u in calls)
    assert not any("/archive/refs/heads/" in u for u in calls)


def test_github_repo_archive_discovers_multiple_skills(client, monkeypatch):
    """Trees API 403 限流时自动无缝降级整包归档，多 Skill 仓库全部候选透明返回。"""
    second_skill = "# 行测题库\n按题型分档练习。\n"
    archive = _zip_bytes(
        {
            "kaogong-skill-main/skills/kaogong/SKILL.md": ROOT_SKILL_MD,
            "kaogong-skill-main/skills/kaogong/references/xingce.md": XINGCE_MD,
            "kaogong-skill-main/skills/tiku/SKILL.md": second_skill,
            "kaogong-skill-main/scripts/install.sh": "#!/usr/bin/env bash\necho ok",
            "kaogong-skill-main/.claude-plugin/plugin.json": PLUGIN_JSON,
        }
    )

    def handler(url: str) -> _FakeResponse:
        if "api.github.com/" in url:
            return _FakeResponse(403, b'{"message":"rate limit exceeded"}')
        if "/archive/refs/heads/" in url:
            return _FakeResponse(200, archive)
        return _FakeResponse(404, b"")

    calls = _patch_http(monkeypatch, handler)
    resp = client.post(
        "/api/skills/fetch-git",
        json={"command_or_url": "https://github.com/KeWang0622/kaogong-skill"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert any("api.github.com/repos/KeWang0622/kaogong-skill/git/trees/" in u for u in calls)
    assert any(u.startswith("https://github.com/KeWang0622/kaogong-skill/archive/") for u in calls)
    assert body["is_bundle"] is True
    assert body["source_type"] == "git"
    assert body["ignored_scripts"] == []
    assert len(body["discovered_skills"]) == 2
    subpaths = {item["subpath"] for item in body["discovered_skills"]}
    assert subpaths == {"skills/kaogong", "skills/tiku"}
    names = {item["name"] for item in body["discovered_skills"]}
    assert "考公上岸全科导师" in names
    # 无 frontmatter 的候选回退 `.claude-plugin/plugin.json` 的 displayName
    assert "考公题库总库" in names


def test_github_archive_failure_falls_back_to_raw_single_file(client, monkeypatch):
    """归档返回 404 时平滑回退 raw 单文件拉取，并保持原 `source_ref` 语义。"""
    def handler(url: str) -> _FakeResponse:
        if "/archive/refs/heads/" in url:
            return _FakeResponse(404, b"")
        if url.endswith("SKILL.md"):
            return _FakeResponse(200, "# 单文件技能\n按步骤讲解。".encode("utf-8"))
        return _FakeResponse(404, b"")

    calls = _patch_http(monkeypatch, handler)
    resp = client.post(
        "/api/skills/fetch-git", json={"command_or_url": "github:owner/repo"}
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["is_bundle"] is False
    assert body["name"] == "单文件技能"
    assert any("/archive/refs/heads/main.zip" in url for url in calls)
    assert calls[-1].startswith("https://raw.githubusercontent.com/owner/repo/")
    assert body["source_ref"] == "github:owner/repo"


# --------------------------------------------------------------------------------------
# 三、`bundle_token` 落盘托管、只读浏览与路径安全
# --------------------------------------------------------------------------------------

def test_bundle_token_persists_hosted_directory_and_browse_endpoints(client):
    """确认安装后整包落盘，只读接口可浏览主纲与参考文档，更新同步、删除联动清理。"""
    created = _install_bundle_skill(client)
    skill_id = created["id"]

    assert created["is_bundle"] is True
    assert created["reference_count"] == 3
    assert created["command_count"] == 2
    assert created["total_package_chars"] > 0
    assert {item["name"] for item in created["commands"]} == {"kaogong-xingce", "kaogong-shenlun"}

    skill_dir = db_manager.get_data_dir() / "skills" / f"skill_{skill_id}"
    assert (skill_dir / "SKILL.md").is_file()
    assert (skill_dir / "references" / "xingce.md").is_file()
    manifest = json.loads((skill_dir / "package.json").read_text(encoding="utf-8"))
    assert manifest["schema_version"] == "2.0"
    assert len(manifest["references"]) == 3
    assert len(manifest["commands"]) == 2
    assert "skills/kaogong/scripts/evil.py" in manifest["ignored_scripts"]

    listing = client.get(f"/api/skills/{skill_id}/files")
    assert listing.status_code == 200, listing.text
    files = listing.json()
    assert files["is_bundle"] is True
    assert files["root_chars"] > 0
    assert len(files["references"]) == 3
    commands = {item["name"]: item for item in files["commands"]}
    assert commands["kaogong-xingce"]["preferred_references"] == ["references/xingce.md"]
    assert "$ARGUMENTS" in commands["kaogong-xingce"]["template"]

    content = client.get(
        f"/api/skills/{skill_id}/files/content", params={"path": "references/xingce.md"}
    )
    assert content.status_code == 200, content.text
    body = content.json()
    assert body["path"] == "references/xingce.md"
    assert body["title"] == "行测速算与常识判断"
    assert "基期量" in body["content"]
    assert body["chars"] == len(body["content"])

    root = client.get(f"/api/skills/{skill_id}/files/content", params={"path": "SKILL.md"})
    assert root.status_code == 200
    assert "考公上岸全科导师" in root.json()["content"]

    # 路径穿越 / 白名单外文件一律 400，Skill 不存在 404
    for bad_path in ("../../etc/passwd", "references/../../../secret.md", "/etc/passwd", "references/nope.md"):
        bad = client.get(f"/api/skills/{skill_id}/files/content", params={"path": bad_path})
        assert bad.status_code == 400, f"{bad_path} -> {bad.status_code}"
        _assert_chinese(bad.json()["detail"])
    missing = client.get("/api/skills/99999/files")
    assert missing.status_code == 404
    _assert_chinese(missing.json()["detail"])

    # 更新instructions 同步覆写 SKILL.md 并刷新清单字数
    updated = client.put(f"/api/skills/{skill_id}", json={"instructions": "更新后的主纲正文"})
    assert updated.status_code == 200, updated.text
    assert (skill_dir / "SKILL.md").read_text(encoding="utf-8") == "更新后的主纲正文"
    refreshed = json.loads((skill_dir / "package.json").read_text(encoding="utf-8"))
    assert refreshed["root_chars"] == len("更新后的主纲正文")
    assert refreshed["total_chars"] < manifest["total_chars"]

    # 删除联动清理托管目录
    assert client.delete(f"/api/skills/{skill_id}").status_code == 200
    assert not skill_dir.exists()


def test_expired_bundle_token_returns_chinese_400(client):
    """无效 / 过期 `bundle_token` 给出通俗中文 400，且不留下半截 Skill。"""
    resp = client.post(
        "/api/skills",
        json={
            "name": "过期技能包",
            "instructions": "主纲正文",
            "bundle_token": "expired-token-value",
        },
    )
    assert resp.status_code == 400
    _assert_chinese(resp.json()["detail"])
    assert client.get("/api/skills").json() == []


# --------------------------------------------------------------------------------------
# 四、AI 满血调度：斜杠命令 + 轨道 A 预加载 + 轨道 B 工具回调
# --------------------------------------------------------------------------------------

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


def _text_completion(content: str, *, prompt_tokens: int = 300, completion_tokens: int = 80) -> SimpleNamespace:
    """构造纯文本补全响应。"""
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
    )


def _tool_completion(name: str, arguments: str, *, call_id: str = "call_1") -> SimpleNamespace:
    """构造带 `tool_calls` 的补全响应（模拟模型发起只读翻书）。"""
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(
                    content="",
                    tool_calls=[
                        SimpleNamespace(
                            id=call_id,
                            type="function",
                            function=SimpleNamespace(name=name, arguments=arguments),
                        )
                    ],
                )
            )
        ],
        usage=SimpleNamespace(prompt_tokens=420, completion_tokens=36, total_tokens=456),
    )


def _install_mock_openai(monkeypatch, responder) -> list[dict[str, Any]]:
    """替换 `ai_service.OpenAI` 并按调用序号响应，确保零联网。"""
    recorded: list[dict[str, Any]] = []

    class _FakeCompletions:
        def __init__(self, init_kwargs: dict[str, Any]) -> None:
            self._init_kwargs = init_kwargs

        def create(self, **kwargs: Any) -> Any:
            snapshot = {
                key: ([dict(item) for item in value] if key == "messages" else value)
                for key, value in kwargs.items()
            }
            info = {"init": dict(self._init_kwargs), "create": snapshot}
            recorded.append(info)
            return responder(len(recorded) - 1, info)

    class _FakeOpenAI:
        def __init__(self, **kwargs: Any) -> None:
            self.chat = SimpleNamespace(completions=_FakeCompletions(kwargs))

    monkeypatch.setattr(ai_service, "OpenAI", _FakeOpenAI)
    return recorded


def _chat_goal_with_bundle(client) -> tuple[int, int]:
    """建目标 + 安装并绑定完整包 Skill，返回 `(goal_id, skill_id)`。"""
    goal = client.post("/api/goals", json={"title": "省考冲刺"}).json()
    skill = _install_bundle_skill(client, goal["id"])
    assert skill["bound_goal_ids"] == [goal["id"]]
    return goal["id"], skill["id"]


def test_chat_slash_command_preloads_and_agent_reads_reference(client, monkeypatch):
    """`/kaogong-xingce` 展开 + 轨道 A 精准预加载 + 轨道 B 两轮工具闭环与透明回传。"""
    _configure_cloud_profile(client)
    goal_id, _ = _chat_goal_with_bundle(client)

    def responder(index: int, info: dict[str, Any]):
        if index == 0:
            return _tool_completion(
                "read_skill_reference",
                json.dumps({"path": "references/shizheng.md"}, ensure_ascii=False),
            )
        return _text_completion("时政热点按会议精神、政策文件、领导人讲话三条线记忆。")

    recorded = _install_mock_openai(monkeypatch, responder)
    resp = client.post(
        "/api/ai/chat",
        json={"message": "/kaogong-xingce 帮我练 30 分钟资料分析速算", "goal_id": goal_id},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert body["active_command"] == "kaogong-xingce"
    assert body["skill_references_used"] == ["references/xingce.md", "references/shizheng.md"]
    assert "模式 /kaogong-xingce" in body["context_used"]
    assert "已翻阅参考" in body["context_used"]
    assert "xingce.md" in body["context_used"]
    assert body["total_tokens"] == 300 + 80 + 420 + 36

    # 第一轮携带 tools，system 已注入完整主纲 + xingce 正文，且未乱加载 shenlun
    first = recorded[0]["create"]
    assert first["tools"] and first["tools"][0]["function"]["name"] == "read_skill_reference"
    system_prompt = first["messages"][0]["content"]
    assert "考公上岸全科导师" in system_prompt
    assert "基期量" in system_prompt
    assert "先总述再分论点" not in system_prompt
    assert "references/shenlun.md" in system_prompt  # 仅出现在清单里，正文未加载

    # 命令模板已展开：`$ARGUMENTS` 被真实参数替换，用户意图进入 user 消息
    user_text = first["messages"][-1]["content"]
    assert "$ARGUMENTS" not in user_text
    assert "行测速算教练身份带练" in user_text
    assert "30 分钟资料分析速算" in user_text

    # 第二轮把工具返回的参考正文回灌给模型后拿到最终正文
    second = recorded[1]["create"]
    tool_messages = [item for item in second["messages"] if item.get("role") == "tool"]
    assert len(tool_messages) == 1
    assert "时政热点按会议精神" in tool_messages[0]["content"]
    assert tool_messages[0]["tool_call_id"] == "call_1"


def test_chat_without_submodule_match_does_not_preload_references(client, monkeypatch):
    """未命中任何具体子模块时绝不乱塞参考书（0 浪费 Token），仅保留清单。"""
    _configure_cloud_profile(client)
    goal_id, _ = _chat_goal_with_bundle(client)

    recorded = _install_mock_openai(monkeypatch, lambda index, info: _text_completion("好的。"))
    resp = client.post("/api/ai/chat", json={"message": "今天状态一般，帮我安排节奏", "goal_id": goal_id})
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert body["active_command"] == ""
    assert body["skill_references_used"] == []
    system_prompt = recorded[0]["create"]["messages"][0]["content"]
    assert "基期量" not in system_prompt
    assert "先总述再分论点" not in system_prompt
    assert "【本次按需预加载的参考文档正文】" not in system_prompt


def test_chat_degrades_silently_when_model_rejects_tools(client, monkeypatch):
    """上游返回 400 不支持 `tools` 时静默剥离并重试成功，绝不向用户抛错。"""
    _configure_cloud_profile(client)
    goal_id, _ = _chat_goal_with_bundle(client)

    class _ToolsUnsupported(Exception):
        status_code = 400

    def responder(index: int, info: dict[str, Any]):
        if "tools" in info["create"]:
            raise _ToolsUnsupported("this model does not support tools")
        return _text_completion("资料分析先找基期量再套公式，先练 3 题热身。")

    recorded = _install_mock_openai(monkeypatch, responder)
    resp = client.post(
        "/api/ai/chat",
        json={"message": "/kaogong-xingce 30 分钟资料分析速算", "goal_id": goal_id},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["active_command"] == "kaogong-xingce"
    assert body["skill_references_used"] == ["references/xingce.md"]
    assert "基期量" in body["reply"]

    assert "tools" in recorded[0]["create"]
    assert "tools" not in recorded[1]["create"]


def test_chat_single_text_skill_keeps_legacy_limits(client, monkeypatch):
    """单文本 Skill 仍按 6×600 历史窗口注入 1800 字主纲，不触发工具与参考预加载。"""
    _configure_cloud_profile(client)
    goal = client.post("/api/goals", json={"title": "线性代数直觉"}).json()
    created = client.post(
        "/api/skills",
        json={
            "name": "单文本技能",
            "instructions": "先讲直觉再补证明。" * 200,
            "bind_goal_id": goal["id"],
        },
    )
    assert created.status_code == 200, created.text
    assert created.json()["is_bundle"] is False
    assert created.json()["reference_count"] == 0

    history = [{"role": "user", "content": "历" * 900} for _ in range(8)]
    recorded = _install_mock_openai(monkeypatch, lambda index, info: _text_completion("可以。"))
    resp = client.post(
        "/api/ai/chat",
        json={"message": "怎么理解特征向量", "goal_id": goal["id"], "history": history},
    )
    assert resp.status_code == 200, resp.text
    sent = recorded[0]["create"]
    assert "tools" not in sent
    assert len(sent["messages"]) == 8  # 1 system + 6 裁剪历史 + 1 当前提问
    assert sent["max_tokens"] == 800
    assert len(sent["messages"][1]["content"]) <= 600
    assert resp.json()["skill_references_used"] == []


def test_read_skill_reference_tool_rejects_out_of_scope_paths(client):
    """轨道 B 工具执行器严格白名单校验，越界 / 未知 skill_id 只回错误文本不抛异常。"""
    created = _install_bundle_skill(client)
    package = skill_service.load_skill_package_index(created["id"])
    assert package is not None
    bundles = [
        {
            "skill_id": created["id"],
            "name": package["name"],
            "references": package["references"],
            "commands": package["commands"],
        }
    ]
    ok_text, used = ai_service._execute_read_skill_reference(
        json.dumps({"path": "references/xingce.md"}), bundles
    )
    assert used == "references/xingce.md"
    assert "基期量" in ok_text

    blocked_text, blocked_used = ai_service._execute_read_skill_reference(
        json.dumps({"path": "../../etc/passwd"}), bundles
    )
    assert blocked_used == ""
    assert "错误" in blocked_text

    unknown_text, unknown_used = ai_service._execute_read_skill_reference(
        json.dumps({"path": "references/xingce.md", "skill_id": 999}), bundles
    )
    assert unknown_used == ""
    assert "错误" in unknown_text

    bad_json, _ = ai_service._execute_read_skill_reference("{not json", bundles)
    assert "错误" in bad_json


def test_bundle_skill_package_files_survive_missing_directory(client):
    """托管目录被手工清理时只读浏览静默回落默认值，绝不 500。"""
    created = _install_bundle_skill(client)
    skill_dir = db_manager.get_data_dir() / "skills" / f"skill_{created['id']}"
    assert skill_dir.is_dir()
    shutil.rmtree(skill_dir)
    assert not skill_dir.exists()

    listed = client.get("/api/skills").json()
    assert listed[0]["is_bundle"] is False
    assert listed[0]["reference_count"] == 0

    files = client.get(f"/api/skills/{created['id']}/files")
    assert files.status_code == 200
    assert files.json()["references"] == []


def test_skill_zip_size_limit_is_twenty_megabytes(client):
    """整包上限放宽至 20MB，但单文本 `.md` 仍维持 5MB 拒绝。"""
    assert skill_service.MAX_ARCHIVE_BYTES == 20 * 1024 * 1024

    oversized_md = client.post(
        "/api/skills/parse-file",
        files={"file": ("huge.md", b"a" * (5 * 1024 * 1024 + 1), "text/markdown")},
    )
    assert oversized_md.status_code == 400
    _assert_chinese(oversized_md.json()["detail"])

    oversized_zip = client.post(
        "/api/skills/parse-file",
        files={"file": ("huge.zip", b"PK" + b"\0" * (20 * 1024 * 1024), "application/zip")},
    )
    assert oversized_zip.status_code == 400
    _assert_chinese(oversized_zip.json()["detail"])


def test_skill_dir_path_is_derived_from_data_dir():
    """托管目录必须动态跟随 `AI_STUDY_DATA_DIR`，保障测试环境 100% 隔离。"""
    directory = skill_service._skill_dir(42)
    assert directory == db_manager.get_data_dir() / "skills" / "skill_42"
    assert Path(directory).is_absolute()
