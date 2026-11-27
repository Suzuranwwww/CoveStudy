"""`/api/skills` 与目标 Skill 绑定全链路隔离测试（工单 T2.7a）。

覆盖范围（严格对齐 `docs/contracts/PHASE2_SKILLS_API.md`）：
1. Skill CRUD 全流程 + `bind_goal_id` 一步创建绑定 + `needs_condense` 阈值；
2. 单目标最多激活 2 个 Skill 的硬拦截（`PUT` / `POST` / `create+bind` 三条路径）；
3. 删除目标只解绑、删除 Skill 自动清绑定（技能本体与历史数据保护）；
4. `parse-file`：.md（含 / 不含 frontmatter）、.json、纯内存 .zip（优先 SKILL.md、忽略脚本与 `..`）、
   非法后缀 / 空文件 / 超 5MB 拒绝、超 6000 字截断；
5. `fetch-git`：5 类粘贴格式解析、Mock raw 回退 SKILL.md → README.md、SSRF 拦截、超时 / 404 友好提示；
6. `GET /api/data/export` 包含 `ai_skills` 与 `goal_skill_bindings` 且无明文密钥。

**零真实公网请求**：所有网络用例通过 monkeypatch 替换 `httpx.Client` 为纯内存假客户端，
驱动真实的 `_http_get_text`（超时、跳转校验、限长读取）逻辑。
"""

from __future__ import annotations

import io
import json
import re
import zipfile

import httpx
import pytest

from backend.services import skill_service

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
LIMIT_DETAIL = "单个学习目标最多同时激活 2 个 Skill，以避免指令冲突与 Token 暴涨，请先解绑其中一个。"
FIVE_MB = 5 * 1024 * 1024


def _assert_chinese(text: str) -> None:
    """断言提示文案包含中文，避免裸抛英文堆栈。"""
    assert text and CJK_RE.search(text), f"提示不是中文：{text!r}"


def _new_goal(client, title: str = "考公上岸") -> int:
    """新建一个学习目标并返回 id。"""
    resp = client.post("/api/goals", json={"title": title})
    assert resp.status_code == 200, resp.text
    return resp.json()["id"]


def _new_skill(client, name: str = "行测速算导师", instructions: str | None = None, **extra) -> dict:
    """新建一个 Skill 并返回完整输出。"""
    payload = {
        "name": name,
        "description": "针对资料分析速算与申论踩点给分",
        "instructions": instructions or "你是一位严谨的公务员考试教练，请逐步拆解解题步骤。",
        "source_type": "manual",
        "source_ref": "",
    }
    payload.update(extra)
    resp = client.post("/api/skills", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _zip_bytes(entries: dict[str, str]) -> bytes:
    """在内存中构造 ZIP 字节串（绝不落盘）。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    return buffer.getvalue()


# --------------------------------------------------------------------------------------
# 网络替身：把 httpx.Client 换成纯内存假客户端（驱动真实 _http_get_text 逻辑）
# --------------------------------------------------------------------------------------

def _patch_http(monkeypatch, handler) -> list[str]:
    """替换 `httpx.Client`，`handler(url)` 返回 `(status, body, headers)`；记录被请求的 URL。"""
    calls: list[str] = []

    class _Response:
        def __init__(self, status: int, body: bytes, headers: dict | None) -> None:
            self.status_code = status
            self.headers = dict(headers or {})
            self._body = body or b""

        @property
        def is_redirect(self) -> bool:
            return self.status_code in (301, 302, 303, 307, 308) and bool(self.headers.get("location"))

        def iter_bytes(self):
            if self._body:
                yield self._body

    class _Stream:
        def __init__(self, response: _Response) -> None:
            self._response = response

        def __enter__(self) -> _Response:
            return self._response

        def __exit__(self, *_: object) -> bool:
            return False

    class _Client:
        def __init__(self, *args: object, **kwargs: object) -> None:
            pass

        def __enter__(self) -> "_Client":
            return self

        def __exit__(self, *_: object) -> bool:
            return False

        def stream(self, method: str, url: str) -> _Stream:
            calls.append(url)
            status, body, headers = handler(url)
            return _Stream(_Response(status, body, headers))

    monkeypatch.setattr(skill_service.httpx, "Client", _Client)
    return calls


# --------------------------------------------------------------------------------------
# 一、Skill CRUD + 一步绑定 + 浓缩阈值
# --------------------------------------------------------------------------------------

def test_skill_crud_flow_with_bind_on_create(client):
    """创建（含一步绑定）→ 列表 → 更新 → 删除 全流程与字段计算正确。"""
    goal_id = _new_goal(client)
    body = "你是一位严谨的公务员考试教练。" * 60  # 840 字
    created = _new_skill(client, instructions=body, bind_goal_id=goal_id)

    assert created["char_count"] == len(body)
    assert created["needs_condense"] is False
    assert created["bound_goal_ids"] == [goal_id]
    assert created["source_type"] == "manual"

    listed = client.get("/api/skills").json()
    assert [item["id"] for item in listed] == [created["id"]]

    second = _new_skill(client, name="申论批改导师")
    listed = client.get("/api/skills").json()
    assert [item["id"] for item in listed] == [second["id"], created["id"]]

    updated = client.put(
        f"/api/skills/{created['id']}",
        json={"name": "行测速算总教练", "instructions": "新" * 2000},
    )
    assert updated.status_code == 200, updated.text
    payload = updated.json()
    assert payload["name"] == "行测速算总教练"
    assert payload["char_count"] == 2000
    assert payload["needs_condense"] is False  # 恰好 2000 字不触发浓缩

    over = client.put(f"/api/skills/{created['id']}", json={"instructions": "新" * 2001})
    assert over.status_code == 200, over.text
    assert over.json()["needs_condense"] is True

    deleted = client.delete(f"/api/skills/{created['id']}")
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "id": created["id"]}
    assert client.get("/api/skills").json()[0]["id"] == second["id"]

    missing = client.put("/api/skills/99999", json={"name": "不存在"})
    assert missing.status_code == 404
    _assert_chinese(missing.json()["detail"])
    assert client.delete("/api/skills/99999").status_code == 404


def test_skill_create_with_missing_goal_returns_404(client):
    """`bind_goal_id` 指向不存在的目标时返回 404 且不落库。"""
    resp = client.post(
        "/api/skills",
        json={"name": "孤儿技能", "instructions": "正文内容", "bind_goal_id": 99999},
    )
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])
    assert client.get("/api/skills").json() == []


# --------------------------------------------------------------------------------------
# 二、单目标最多激活 2 个 Skill（三条路径硬拦截）
# --------------------------------------------------------------------------------------

def test_active_skill_limit_on_create_bind(client):
    """`create + bind` 路径：第 3 个返回 400 且不留下半截 Skill。"""
    goal_id = _new_goal(client)
    _new_skill(client, name="技能一", bind_goal_id=goal_id)
    _new_skill(client, name="技能二", bind_goal_id=goal_id)

    resp = client.post(
        "/api/skills",
        json={"name": "技能三", "instructions": "第三条指令", "bind_goal_id": goal_id},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == LIMIT_DETAIL
    assert len(client.get("/api/skills").json()) == 2


def test_active_skill_limit_on_bind_and_replace(client):
    """`POST` 单绑与 `PUT` 原子替换路径：超过 2 个均返回 400 中文提示。"""
    goal_id = _new_goal(client)
    ids = [_new_skill(client, name=f"技能{i}")["id"] for i in range(3)]

    assert client.post(f"/api/goals/{goal_id}/skills/{ids[0]}").status_code == 200
    assert client.post(f"/api/goals/{goal_id}/skills/{ids[1]}").status_code == 200

    third = client.post(f"/api/goals/{goal_id}/skills/{ids[2]}")
    assert third.status_code == 400
    assert third.json()["detail"] == LIMIT_DETAIL

    replaced = client.put(f"/api/goals/{goal_id}/skills", json={"skill_ids": ids})
    assert replaced.status_code == 400
    assert replaced.json()["detail"] == LIMIT_DETAIL

    assert client.put(f"/api/goals/{goal_id}/skills", json={"skill_ids": [ids[1], ids[1], ids[0]]}).status_code == 200
    items = client.get(f"/api/goals/{goal_id}/skills").json()
    assert [item["skill_id"] for item in items] == [ids[1], ids[0]]  # 去重保序

    # 已绑定幂等：重复 POST 不产生重复行、不报错
    again = client.post(f"/api/goals/{goal_id}/skills/{ids[0]}")
    assert again.status_code == 200
    assert len(client.get(f"/api/goals/{goal_id}/skills").json()) == 2

    cleared = client.put(f"/api/goals/{goal_id}/skills", json={"skill_ids": []})
    assert cleared.status_code == 200
    assert cleared.json() == []

    unfound = client.put("/api/goals/99999/skills", json={"skill_ids": []})
    assert unfound.status_code == 404


def test_bind_unknown_skill_returns_404(client):
    """绑定不存在的 Skill 返回 404 中文提示。"""
    goal_id = _new_goal(client)
    resp = client.post(f"/api/goals/{goal_id}/skills/12345")
    assert resp.status_code == 404
    _assert_chinese(resp.json()["detail"])


# --------------------------------------------------------------------------------------
# 三、删除保护：删目标只解绑、删 Skill 清绑定
# --------------------------------------------------------------------------------------

def test_delete_goal_keeps_skill_but_clears_binding(client):
    """删除目标后 Skill 本体保留、绑定行清空、`bound_goal_ids` 变空。"""
    goal_id = _new_goal(client)
    skill = _new_skill(client, bind_goal_id=goal_id)

    assert client.delete(f"/api/goals/{goal_id}").status_code == 200

    listed = client.get("/api/skills").json()
    assert [item["id"] for item in listed] == [skill["id"]]
    assert listed[0]["bound_goal_ids"] == []
    assert client.get("/api/data/export").json()["goal_skill_bindings"] == []


def test_delete_skill_clears_bindings(client):
    """删除 Skill 后其所有目标绑定自动清理，目标本身仍在。"""
    goal_id = _new_goal(client)
    skill = _new_skill(client, bind_goal_id=goal_id)

    assert client.delete(f"/api/skills/{skill['id']}").status_code == 200

    assert client.get(f"/api/goals/{goal_id}/skills").json() == []
    assert client.get("/api/data/export").json()["goal_skill_bindings"] == []
    assert client.get("/api/goals").json()[0]["id"] == goal_id

    unbound = client.delete(f"/api/goals/{goal_id}/skills/{skill['id']}")
    assert unbound.status_code == 404
    _assert_chinese(unbound.json()["detail"])


def test_unbind_keeps_skill_body(client):
    """解绑只删关系，Skill 仍可在技能库中复用。"""
    goal_id = _new_goal(client)
    skill = _new_skill(client, bind_goal_id=goal_id)

    resp = client.delete(f"/api/goals/{goal_id}/skills/{skill['id']}")
    assert resp.status_code == 200
    assert resp.json() == {"unbound": True, "goal_id": goal_id, "skill_id": skill["id"]}
    assert client.get(f"/api/goals/{goal_id}/skills").json() == []
    assert client.get("/api/skills").json()[0]["id"] == skill["id"]


# --------------------------------------------------------------------------------------
# 四、通道 ①：本地上传解析（纯内存、只读不写库）
# --------------------------------------------------------------------------------------

def test_parse_markdown_with_frontmatter(client):
    """`.md` 含 frontmatter：优先取 name / description，正文完整保留。"""
    content = "---\nname: 申论踩点导师\ndescription: 按踩分点逐条批改\n---\n# 申论写作\n请逐条点评。"
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": ("shenlun.md", content.encode("utf-8"), "text/markdown")},
    )
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["name"] == "申论踩点导师"
    assert payload["description"] == "按踩分点逐条批改"
    assert payload["instructions"] == "# 申论写作\n请逐条点评。"
    assert payload["source_type"] == "upload"
    assert payload["source_ref"] == "shenlun.md"
    assert payload["truncated"] is False
    assert payload["needs_condense"] is False
    # 只读不写库
    assert client.get("/api/skills").json() == []


def test_parse_markdown_without_frontmatter_uses_first_heading(client):
    """无 frontmatter 时取首个 `# 标题`；连标题都没有时退回文件名。"""
    heading = client.post(
        "/api/skills/parse-file",
        files={"file": ("notes.md", "# 我的复盘技能\n先复述再提问。".encode("utf-8"), "text/markdown")},
    )
    assert heading.status_code == 200, heading.text
    assert heading.json()["name"] == "我的复盘技能"
    assert heading.json()["description"] == ""

    plain = client.post(
        "/api/skills/parse-file",
        files={"file": ("error_book.txt", "纯文本内容，没有任何标题。".encode("utf-8"), "text/plain")},
    )
    assert plain.status_code == 200, plain.text
    assert plain.json()["name"] == "error_book"


def test_parse_json_skill_file(client):
    """`.json` 读取 name / description / instructions，结构非法时 400。"""
    good = {"name": "英语精读教练", "description": "长难句拆解", "instructions": "请先划分句子成分。"}
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": ("skill.json", json.dumps(good, ensure_ascii=False).encode("utf-8"), "application/json")},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["name"] == "英语精读教练"
    assert resp.json()["instructions"] == "请先划分句子成分。"

    missing = client.post(
        "/api/skills/parse-file",
        files={"file": ("bad.json", b'{"name": "x"}', "application/json")},
    )
    assert missing.status_code == 400
    _assert_chinese(missing.json()["detail"])

    broken = client.post(
        "/api/skills/parse-file",
        files={"file": ("broken.json", b"{not json", "application/json")},
    )
    assert broken.status_code == 400
    _assert_chinese(broken.json()["detail"])

    array = client.post(
        "/api/skills/parse-file",
        files={"file": ("array.json", b'[1, 2]', "application/json")},
    )
    assert array.status_code == 400


def test_parse_zip_prefers_skill_md_and_ignores_scripts(client):
    """ZIP 优先挑 SKILL.md，忽略 `.py` 脚本与含 `..` 的路径穿越成员。"""
    payload = _zip_bytes(
        {
            "pkg/evil.py": "print('hacked')",
            "../evil.md": "# EVIL\n恶意内容",
            "pkg/README.md": "# README 干扰项\n不应被选中",
            "pkg/SKILL.md": "# 资料分析速算\n先看选项再估算。",
        }
    )
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": ("kaogong.zip", payload, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["source_ref"] == "kaogong.zip -> pkg/SKILL.md"
    assert body["instructions"] == "# 资料分析速算\n先看选项再估算。"
    assert body["name"] == "资料分析速算"
    assert "hacked" not in body["instructions"]


def test_parse_zip_falls_back_to_readme_and_rejects_script_only(client):
    """无 SKILL.md 时回退 README.md；ZIP 内只有脚本时 400 拒绝。"""
    readme_only = _zip_bytes({"docs/README.md": "# 通用技能\n按步骤讲解。"})
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": ("readme.zip", readme_only, "application/zip")},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["source_ref"] == "readme.zip -> docs/README.md"

    scripts_only = _zip_bytes({"run.py": "print(1)", "deploy.sh": "rm -rf /"})
    blocked = client.post(
        "/api/skills/parse-file",
        files={"file": ("scripts.zip", scripts_only, "application/zip")},
    )
    assert blocked.status_code == 400
    _assert_chinese(blocked.json()["detail"])

    broken = client.post(
        "/api/skills/parse-file",
        files={"file": ("broken.zip", b"not a zip", "application/zip")},
    )
    assert broken.status_code == 400
    _assert_chinese(broken.json()["detail"])


def test_parse_upload_rejects_invalid_suffix_empty_and_oversize(client):
    """非法后缀、空文件、超 5MB 一律 400 通俗中文。"""
    exe = client.post("/api/skills/parse-file", files={"file": ("tool.exe", b"MZ", "application/octet-stream")})
    assert exe.status_code == 400
    _assert_chinese(exe.json()["detail"])

    empty = client.post("/api/skills/parse-file", files={"file": ("empty.md", b"", "text/markdown")})
    assert empty.status_code == 400
    _assert_chinese(empty.json()["detail"])

    oversize = client.post(
        "/api/skills/parse-file",
        files={"file": ("huge.md", b"a" * (FIVE_MB + 1), "text/markdown")},
    )
    assert oversize.status_code == 400
    _assert_chinese(oversize.json()["detail"])


def test_parse_truncates_instructions_over_6000_chars(client):
    """超过 6000 字安全截断并标记 `truncated` / `raw_char_count`。"""
    raw = "技" * 7000
    resp = client.post(
        "/api/skills/parse-file",
        files={"file": ("long.md", raw.encode("utf-8"), "text/markdown")},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert len(body["instructions"]) == 6000
    assert body["truncated"] is True
    assert body["raw_char_count"] == 7000
    assert body["needs_condense"] is True


# --------------------------------------------------------------------------------------
# 五、通道 ②：Git 命令 / GitHub 链接防限流拉取（全部 Mock，零真实公网请求）
# --------------------------------------------------------------------------------------

def test_fetch_git_parses_all_pasted_formats(client, monkeypatch):
    """5 类粘贴格式均解析到同一 GitHub 仓库并走 raw 直链。"""
    calls = _patch_http(monkeypatch, lambda url: (200, "# 通用技能\n按步骤讲解。".encode("utf-8"), None))

    inputs = [
        "git clone https://github.com/owner/repo.git",
        'dsh plugin add "github:owner/repo#main"',
        "github:owner/repo",
        "https://github.com/owner/repo/tree/main/sub",
        "https://github.com/owner/repo/blob/main/SKILL.md",
        "https://raw.githubusercontent.com/owner/repo/main/SKILL.md",
    ]
    for text in inputs:
        calls.clear()
        resp = client.post("/api/skills/fetch-git", json={"command_or_url": text})
        assert resp.status_code == 200, f"{text} -> {resp.text}"
        body = resp.json()
        assert body["source_type"] == "git"
        assert body["instructions"].startswith("# 通用技能")
        assert calls and calls[0].startswith("https://raw.githubusercontent.com/owner/repo/")
        assert "/api/" not in "".join(calls)  # 绝不调用 GitHub REST API


def test_fetch_git_falls_back_from_skill_md_to_readme(client, monkeypatch):
    """Mock raw 404：同一分支按 SKILL.md → skill/SKILL.md → README.md 回退，再按 dev → main → master。"""
    seen: list[str] = []

    def handler(url: str):
        seen.append(url)
        if url.endswith("/README.md"):
            return 200, "# 备用说明\n从 README 读取技能。".encode("utf-8"), None
        return 404, b"", None

    _patch_http(monkeypatch, handler)
    resp = client.post("/api/skills/fetch-git", json={"command_or_url": "github:owner/repo#dev"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["name"] == "备用说明"
    assert seen == [
        "https://raw.githubusercontent.com/owner/repo/dev/SKILL.md",
        "https://raw.githubusercontent.com/owner/repo/dev/skill/SKILL.md",
        "https://raw.githubusercontent.com/owner/repo/dev/README.md",
    ]

    seen.clear()

    def branch_handler(url: str):
        seen.append(url)
        if "/master/" in url:
            return 200, "# 主分支技能\n主分支内容。".encode("utf-8"), None
        return 404, b"", None

    _patch_http(monkeypatch, branch_handler)
    fallback = client.post("/api/skills/fetch-git", json={"command_or_url": "github:owner/repo#dev"})
    assert fallback.status_code == 200, fallback.text
    assert seen[0].endswith("/dev/SKILL.md")
    assert seen[-1].endswith("/master/SKILL.md")


def test_fetch_git_direct_markdown_url(client, monkeypatch):
    """公开 `.md` 直链直接拉取，`source_ref` 保留原始链接。"""
    url = "https://example.com/docs/skill.md"
    _patch_http(monkeypatch, lambda target: (200, "# 直链技能\n正文。".encode("utf-8"), None))
    resp = client.post("/api/skills/fetch-git", json={"command_or_url": url})
    assert resp.status_code == 200, resp.text
    assert resp.json()["source_ref"] == url
    assert resp.json()["name"] == "直链技能"


def test_fetch_git_blocks_ssrf(client, monkeypatch):
    """本机 / 私网 / 链路本地地址一律 400，且绝不发起请求。"""
    calls = _patch_http(monkeypatch, lambda url: (200, b"# x", None))
    for bad in [
        "http://127.0.0.1/skill.md",
        "http://192.168.1.1/skill.md",
        "https://localhost/SKILL.md",
        "http://10.0.0.8/skill.md",
        "http://169.254.169.254/latest/meta-data.md",
    ]:
        resp = client.post("/api/skills/fetch-git", json={"command_or_url": bad})
        assert resp.status_code == 400, f"{bad} -> {resp.status_code}"
        _assert_chinese(resp.json()["detail"])
    assert calls == []


def test_fetch_git_blocks_redirect_to_internal_host(client, monkeypatch):
    """跳转目标落到内网时同样拦截（防跳转绕过）。"""
    def handler(url: str):
        if url.startswith("https://example.com"):
            return 302, b"", {"location": "http://127.0.0.1/secret.md"}
        return 200, b"# leaked", None

    _patch_http(monkeypatch, handler)
    resp = client.post("/api/skills/fetch-git", json={"command_or_url": "https://example.com/skill.md"})
    assert resp.status_code == 400
    _assert_chinese(resp.json()["detail"])


def test_fetch_git_timeout_and_404_are_friendly(client, monkeypatch):
    """超时返回 502 中文提示；所有候选 404 返回 400 中文提示，绝不抛 500。"""
    def timeout_handler(url: str):
        raise httpx.TimeoutException("mock timeout")

    _patch_http(monkeypatch, timeout_handler)
    timeout = client.post("/api/skills/fetch-git", json={"command_or_url": "git clone https://github.com/a/b"})
    assert timeout.status_code == 502
    _assert_chinese(timeout.json()["detail"])

    _patch_http(monkeypatch, lambda url: (404, b"", None))
    not_found = client.post("/api/skills/fetch-git", json={"command_or_url": "github:owner/repo"})
    assert not_found.status_code == 400
    _assert_chinese(not_found.json()["detail"])

    direct_404 = client.post("/api/skills/fetch-git", json={"command_or_url": "https://example.com/gone.md"})
    assert direct_404.status_code == 400
    _assert_chinese(direct_404.json()["detail"])

    _patch_http(monkeypatch, lambda url: (500, b"", None))
    upstream = client.post("/api/skills/fetch-git", json={"command_or_url": "https://example.com/boom.md"})
    assert upstream.status_code == 400
    _assert_chinese(upstream.json()["detail"])


def test_fetch_git_rejects_unrecognized_or_non_text_link(client, monkeypatch):
    """无法识别的内容与非 .md/.txt 网页链接返回 400 中文提示。"""
    _patch_http(monkeypatch, lambda url: (200, b"# x", None))
    junk = client.post("/api/skills/fetch-git", json={"command_or_url": "随便粘贴一段没有地址的文字"})
    assert junk.status_code == 400
    _assert_chinese(junk.json()["detail"])

    webpage = client.post("/api/skills/fetch-git", json={"command_or_url": "https://example.com/index.html"})
    assert webpage.status_code == 400
    _assert_chinese(webpage.json()["detail"])

    private_ssh = client.post("/api/skills/fetch-git", json={"command_or_url": "https://github.com/../etc"})
    assert private_ssh.status_code == 400


# --------------------------------------------------------------------------------------
# 六、数据导出向后兼容增强
# --------------------------------------------------------------------------------------

def test_export_contains_skills_tables_without_plaintext_key(client):
    """导出包含 `ai_skills` 与 `goal_skill_bindings`，且绝不含明文 `api_key`。"""
    goal_id = _new_goal(client)
    skill = _new_skill(client, bind_goal_id=goal_id)

    resp = client.get("/api/data/export")
    assert resp.status_code == 200
    payload = resp.json()

    assert [item["id"] for item in payload["ai_skills"]] == [skill["id"]]
    assert payload["ai_skills"][0]["instructions"] == skill["instructions"]
    assert len(payload["goal_skill_bindings"]) == 1
    binding = payload["goal_skill_bindings"][0]
    assert binding["goal_id"] == goal_id and binding["skill_id"] == skill["id"]
    assert binding["enabled"] is True

    raw = resp.text
    assert "api_key" not in raw
    for profile in payload["settings"]["llm"]["profiles"]:
        assert "api_key" not in profile
