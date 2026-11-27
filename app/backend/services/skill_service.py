"""Skill 服务层：本地文件纯内存解析引擎 + Git 命令 / GitHub 链接防限流安全拉取引擎。

职责边界（严格对齐 `docs/contracts/PHASE2_SKILLS_API.md`，工单 `T2.7a`）：
1. 通道 ①：`.md` / `.txt` / `.json` / `.zip` 纯文本沙箱解析；ZIP 全程 `io.BytesIO` 内存读取，
   **绝不落盘、绝不读取或执行任何脚本 / 二进制**；
2. 通道 ②：粘贴 `git clone ...` / `github:owner/repo` / GitHub `tree`·`blob` 链接 / raw 直链时，
   直接请求 `raw.githubusercontent.com`（完全绕开 GitHub API 60 次/小时匿名限流），
   并在每次请求与跳转前做 SSRF 硬拦截（私网 / 回环 / 链路本地一律 400）；
3. 所有异常均为可翻译成通俗中文的业务异常（`SkillParseError` → 400、`SkillFetchError` → 502），
   绝不向上抛 500 堆栈，也绝不发真实公网请求给自动化测试。
"""

from __future__ import annotations

import io
import ipaddress
import json
import re
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urljoin, urlparse

import httpx

from ..core import db_manager

# --------------------------------------------------------------------------------------
# 一、常量（与契约、Pydantic 模型保持同一套阈值）
# --------------------------------------------------------------------------------------

ALLOWED_UPLOAD_SUFFIXES = (".md", ".txt", ".json", ".zip")
MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 单文件 5MB 上限
MAX_ZIP_ENTRY_BYTES = 512 * 1024  # 单条 ZIP 文本条目上限，防 zip 炸弹
MAX_FETCH_BYTES = 512 * 1024  # 单次网络响应读取上限
MAX_INSTRUCTIONS_CHARS = db_manager.SKILL_INSTRUCTIONS_MAX
NEEDS_CONDENSE_CHARS = db_manager.SKILL_NEEDS_CONDENSE_CHARS
HTTP_TIMEOUT_SECONDS = 10.0
MAX_REDIRECTS = 3
USER_AGENT = "AIStudyCore/1.0 (local skill importer)"

_GITHUB_HOSTS = ("github.com", "www.github.com")
_RAW_GITHUB_HOST = "raw.githubusercontent.com"
_TEXT_SUFFIXES = (".md", ".txt")

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_GITHUB_SHORTHAND_RE = re.compile(
    r"github:\s*([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)(?:#([A-Za-z0-9_./-]*))?",
    re.IGNORECASE,
)
_URL_RE = re.compile(r"https?://[^\s\"'<>`]+", re.IGNORECASE)
_BLOCKED_HOSTS = {"localhost", "localhost.localdomain", "ip6-localhost", "0.0.0.0", "[::]"}
_BLOCKED_SUFFIXES = (".local", ".localdomain", ".internal")


class SkillParseError(ValueError):
    """用户输入 / 文件内容不合规（路由层翻译成 HTTP 400 中文提示）。"""


class SkillFetchError(RuntimeError):
    """外网拉取失败（超时 / 连接异常，路由层翻译成 HTTP 502 中文提示）。"""


# --------------------------------------------------------------------------------------
# 二、通用解码与文本抽取
# --------------------------------------------------------------------------------------

def _decode_text(data: bytes) -> str:
    """按 UTF-8（含 BOM）→ GBK → 忽略错误 的顺序解码，兼容 Windows 老文档。"""
    for encoding in ("utf-8-sig", "gbk"):
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", errors="ignore")


def _strip_quotes(value: str) -> str:
    """去掉 YAML 值两侧的单/双引号。"""
    text = value.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        return text[1:-1].strip()
    return text


def _split_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """拆分开头可选 `--- ... ---` YAML frontmatter，返回 (元信息, 正文)。

    只做轻量安全解析（仅取 `name` / `description` 两个单行键），不引入额外重依赖。
    """
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    if not lines or lines[0].strip() != "---":
        return {}, normalized
    for index in range(1, min(len(lines), 80)):
        if lines[index].strip() != "---":
            continue
        meta: dict[str, str] = {}
        for line in lines[1:index]:
            if ":" not in line or line.lstrip().startswith("#"):
                continue
            key, _, value = line.partition(":")
            key = key.strip().lower()
            if key in ("name", "description"):
                parsed = _strip_quotes(value)
                if parsed:
                    meta[key] = parsed
        return meta, "\n".join(lines[index + 1 :])
    return {}, normalized


def _first_heading(body: str) -> str:
    """取正文前 40 行内首个 Markdown 标题作为默认名称。"""
    for line in body.split("\n")[:40]:
        stripped = line.strip()
        if stripped.startswith("#"):
            title = stripped.lstrip("#").strip()
            if title:
                return title
    return ""


def _finalize_preview(
    name: str,
    description: str,
    instructions: str,
    source_type: str,
    source_ref: str,
) -> dict[str, Any]:
    """统一收口：截断 6000 字、记录原文总字数、计算 `needs_condense` 与来源追溯。"""
    body = str(instructions or "").strip()
    raw_char_count = len(body)
    truncated = raw_char_count > MAX_INSTRUCTIONS_CHARS
    if truncated:
        body = body[:MAX_INSTRUCTIONS_CHARS]
    return {
        "name": (str(name or "").strip() or "未命名技能")[: db_manager.SKILL_NAME_MAX],
        "description": str(description or "").strip()[: db_manager.SKILL_DESC_MAX],
        "instructions": body,
        "source_type": source_type,
        "source_ref": str(source_ref or "").strip()[: db_manager.SKILL_SOURCE_REF_MAX],
        "raw_char_count": raw_char_count,
        "truncated": truncated,
        "needs_condense": len(body) > NEEDS_CONDENSE_CHARS,
    }


def _preview_from_markdown(
    filename: str,
    text: str,
    source_type: str,
    source_ref: str,
) -> dict[str, Any]:
    """把 Markdown / 纯文本解析为预览结构：frontmatter → 首个标题 → 文件名兜底。"""
    meta, body = _split_frontmatter(text)
    instructions = body.strip()
    if not instructions:
        raise SkillParseError("文件里没有解析到可用的技能指令正文，请检查内容后重试。")
    name = meta.get("name") or _first_heading(body) or Path(filename).stem or "未命名技能"
    return _finalize_preview(name, meta.get("description", ""), instructions, source_type, source_ref)


# --------------------------------------------------------------------------------------
# 三、通道 ①：本地上传文件纯内存解析（只读不写库）
# --------------------------------------------------------------------------------------

def _pick_zip_entry(candidates: list[tuple[str, int, str]]) -> tuple[str, int, str]:
    """按 SKILL.md → README.md → 首个 .md/.txt（深度最浅优先）挑选要读取的条目。"""
    def sort_key(item: tuple[str, int, str]) -> tuple[int, int, str]:
        base, depth, member = item
        if base == "skill.md":
            rank = 0
        elif base == "readme.md":
            rank = 1
        else:
            rank = 2
        return rank, depth, member.lower()

    return sorted(candidates, key=sort_key)[0]


def _read_zip_entry(archive: zipfile.ZipFile, member: str) -> bytes:
    """在内存中读取单个文本条目，最多读 512KB（超出即截断，防 zip 炸弹）。"""
    try:
        with archive.open(member) as handle:
            return handle.read(MAX_ZIP_ENTRY_BYTES + 1)[:MAX_ZIP_ENTRY_BYTES]
    except (RuntimeError, OSError, zipfile.BadZipFile) as exc:
        raise SkillParseError("ZIP 内的文本文件无法读取（可能已加密或损坏）。") from exc


def _parse_zip(filename: str, data: bytes) -> dict[str, Any]:
    """纯内存解析 ZIP：忽略目录、`..` 路径穿越与绝对路径，只认 .md/.txt 纯文本。"""
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise SkillParseError("ZIP 文件已损坏或不是合法的压缩包。") from exc

    with archive:
        candidates: list[tuple[str, int, str]] = []
        for info in archive.infolist():
            if info.is_dir():
                continue
            member = info.filename.replace("\\", "/").strip()
            if not member:
                continue
            parts = [item for item in member.split("/") if item not in ("", ".")]
            if any(item == ".." for item in parts):
                continue
            if member.startswith("/") or (parts and ":" in parts[0]):
                continue
            if Path(member).suffix.lower() not in _TEXT_SUFFIXES:
                continue
            candidates.append((parts[-1].lower(), len(parts), member))

        if not candidates:
            raise SkillParseError("ZIP 里没有找到 .md / .txt 纯文本技能文件。")

        _, _, member = _pick_zip_entry(candidates)
        text = _decode_text(_read_zip_entry(archive, member))

    return _preview_from_markdown(Path(member).name, text, "upload", f"{filename} -> {member}")


def _parse_json(filename: str, data: bytes) -> dict[str, Any]:
    """解析标准 JSON 技能文件，要求最外层为对象且 `instructions` 为非空文本。"""
    try:
        payload = json.loads(_decode_text(data))
    except (json.JSONDecodeError, ValueError) as exc:
        raise SkillParseError("JSON 文件格式不正确，无法解析。") from exc
    if not isinstance(payload, dict):
        raise SkillParseError("JSON 文件的最外层必须是对象，且包含 name / instructions 字段。")

    instructions = payload.get("instructions")
    if not isinstance(instructions, str) or not instructions.strip():
        raise SkillParseError("JSON 文件中缺少非空的 instructions 文本字段。")
    name = payload.get("name")
    description = payload.get("description")
    return _finalize_preview(
        name if isinstance(name, str) and name.strip() else Path(filename).stem,
        description if isinstance(description, str) else "",
        instructions,
        "upload",
        filename,
    )


def parse_upload(filename: str, data: bytes) -> dict[str, Any]:
    """解析上传的技能文件，返回与 `SkillPreviewOut` 1:1 对齐的字典（只读不写库）。"""
    safe_name = Path(str(filename or "skill.md").replace("\\", "/")).name or "skill.md"
    suffix = Path(safe_name).suffix.lower()
    if suffix not in ALLOWED_UPLOAD_SUFFIXES:
        raise SkillParseError("仅支持 .md / .txt / .json / .zip 格式的技能文件，请检查后重新上传。")
    if not data:
        raise SkillParseError("上传的文件是空的，请选择包含技能指令的文件。")
    if len(data) > MAX_UPLOAD_BYTES:
        raise SkillParseError("文件超过 5MB 上限，请精简内容后再上传。")
    if suffix == ".zip":
        return _parse_zip(safe_name, data)
    if suffix == ".json":
        return _parse_json(safe_name, data)
    return _preview_from_markdown(safe_name, _decode_text(data), "upload", safe_name)


# --------------------------------------------------------------------------------------
# 四、SSRF 防护与受限 HTTP 拉取
# --------------------------------------------------------------------------------------

def _assert_public_url(url: str) -> None:
    """SSRF 硬拦截：仅放行 http/https 公网地址，私网 / 回环 / 链路本地 / 保留网段一律拒绝。"""
    try:
        parsed = urlparse(str(url or "").strip())
    except ValueError as exc:
        raise SkillParseError("链接格式不正确，无法解析域名。") from exc

    if parsed.scheme.lower() not in ("http", "https"):
        raise SkillParseError("仅支持 http:// 或 https:// 公开链接。")
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        raise SkillParseError("链接格式不正确，缺少有效域名。")
    if host in _BLOCKED_HOSTS or host.endswith(_BLOCKED_SUFFIXES):
        raise SkillParseError("出于安全考虑，禁止访问本机或内网地址，请改用公网 GitHub 链接。")

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return  # 普通域名：由 HTTP 客户端解析，公网域名放行
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if not ip.is_global or ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
        raise SkillParseError("出于安全考虑，禁止访问本机或内网地址，请改用公网 GitHub 链接。")


def _http_get_text(url: str, max_bytes: int = MAX_FETCH_BYTES) -> tuple[int, bytes]:
    """受限 GET：强制 10 秒超时、手动跟随最多 3 次跳转（每跳都重做 SSRF 校验）、限长读取。

    返回 `(status_code, content)`；非 200 时内容为空字节，由调用方给出通俗中文提示。
    网络异常统一抛 :class:`SkillFetchError`（路由层转 502），绝不冒泡成 500。
    """
    current = str(url or "").strip()
    for _ in range(MAX_REDIRECTS + 1):
        _assert_public_url(current)
        try:
            with httpx.Client(
                timeout=HTTP_TIMEOUT_SECONDS,
                follow_redirects=False,
                headers={"User-Agent": USER_AGENT},
            ) as client:
                with client.stream("GET", current) as response:
                    if response.is_redirect:
                        location = response.headers.get("location", "").strip()
                        if not location:
                            return response.status_code, b""
                        current = urljoin(current, location)
                        continue
                    if response.status_code != 200:
                        return response.status_code, b""
                    chunks: list[bytes] = []
                    total = 0
                    for chunk in response.iter_bytes():
                        chunks.append(chunk)
                        total += len(chunk)
                        if total >= max_bytes:
                            break
                    return 200, b"".join(chunks)[:max_bytes]
        except httpx.TimeoutException as exc:
            raise SkillFetchError("连接超时，无法拉取该 Skill，请检查网络或改用本地上传导入。") from exc
        except httpx.HTTPError as exc:
            raise SkillFetchError("无法连接远端拉取该 Skill，请检查网络或改用本地上传导入。") from exc
    raise SkillFetchError("该链接跳转次数过多，已停止拉取，请改用可直接访问的链接。")


# --------------------------------------------------------------------------------------
# 五、通道 ②：Git 命令 / GitHub 链接解析与防限流拉取
# --------------------------------------------------------------------------------------

def _github_target(owner: str, repo: str, branch: str, path: str) -> dict[str, str]:
    """校验 owner / repo 片段并组装 GitHub 目标结构。"""
    owner_val = str(owner or "").strip()
    repo_val = str(repo or "").strip()
    if repo_val.lower().endswith(".git"):
        repo_val = repo_val[:-4]
    for value in (owner_val, repo_val):
        if not value or not _SAFE_SEGMENT_RE.match(value) or value in (".", ".."):
            raise SkillParseError("仓库 owner / repo 名称不合法，请检查粘贴内容。")
    return {
        "kind": "github",
        "owner": owner_val,
        "repo": repo_val,
        "branch": str(branch or "").strip().strip("/"),
        "path": str(path or "").strip().strip("/"),
    }


def _parse_url(url: str) -> dict[str, str]:
    """把 GitHub 仓库 / tree / blob / raw 链接或公开文本直链解析成统一目标。"""
    try:
        parsed = urlparse(url)
    except ValueError as exc:
        raise SkillParseError("链接格式不正确，无法解析域名。") from exc
    if parsed.scheme.lower() not in ("http", "https"):
        raise SkillParseError("仅支持 http:// 或 https:// 公开链接。")

    host = (parsed.hostname or "").lower()
    segments = [unquote(item) for item in parsed.path.split("/") if item]

    if host in _GITHUB_HOSTS:
        if len(segments) < 2:
            raise SkillParseError("GitHub 链接不完整，应形如 https://github.com/owner/repo。")
        branch, path = "", ""
        if len(segments) >= 4 and segments[2] in ("tree", "blob"):
            branch = segments[3]
            path = "/".join(segments[4:])
        return _github_target(segments[0], segments[1], branch, path)

    if host == _RAW_GITHUB_HOST:
        if len(segments) < 4:
            raise SkillParseError(
                "raw 链接不完整，应形如 https://raw.githubusercontent.com/owner/repo/branch/SKILL.md。"
            )
        return _github_target(segments[0], segments[1], segments[2], "/".join(segments[3:]))

    if not parsed.path.lower().rstrip("/").endswith(_TEXT_SUFFIXES):
        raise SkillParseError("目前仅支持直接拉取 .md / .txt 纯文本文档链接，其他网页请改用本地上传导入。")
    return {"kind": "url", "url": url}


def parse_git_command(command_or_url: str) -> dict[str, str]:
    """识别 `git clone ...`、`github:owner/repo#ref`、GitHub tree/blob、raw 与文本直链。"""
    raw = str(command_or_url or "").strip().strip("\"'`")
    if not raw:
        raise SkillParseError("请粘贴 Git 命令或 GitHub 链接。")

    match = _URL_RE.search(raw)
    if match:
        return _parse_url(match.group(0).rstrip(".,;:)]}）】"))
    shorthand = _GITHUB_SHORTHAND_RE.search(raw)
    if shorthand:
        return _github_target(shorthand.group(1), shorthand.group(2), shorthand.group(3) or "", "")
    raise SkillParseError(
        "没能识别出仓库地址，支持 git clone 命令、github:owner/repo 简写、GitHub 仓库/文件链接或 .md 直链。"
    )


def _github_source_ref(owner: str, repo: str, branch: str, path: str) -> str:
    """组装可追溯来源标记：根级 SKILL.md 简写为 `github:owner/repo`。"""
    ref = f"github:{owner}/{repo}"
    if path not in ("SKILL.md", "README.md", "skill/SKILL.md"):
        ref = f"{ref}#{branch}/{path}"
    return ref


def _github_candidates(path: str) -> list[str]:
    """按「指定文件 → `<sub>/SKILL.md` → `<sub>/skill/SKILL.md` → `<sub>/README.md`」生成候选路径。"""
    subdir = ""
    if path:
        if path.lower().endswith(_TEXT_SUFFIXES):
            subdir = path.rsplit("/", 1)[0] if "/" in path else ""
        else:
            subdir = path
    prefix = f"{subdir}/" if subdir else ""
    ordered: list[str] = [path] if path else []
    ordered.extend(f"{prefix}{name}" for name in ("SKILL.md", "skill/SKILL.md", "README.md"))
    return list(dict.fromkeys(item for item in ordered if item))


def _fetch_github(target: dict[str, str]) -> dict[str, Any]:
    """直接拼 `raw.githubusercontent.com` 拉取，绕开 GitHub API 匿名限流。"""
    owner, repo = target["owner"], target["repo"]
    branches = [target["branch"]] if target["branch"] else []
    for fallback in ("main", "master"):
        if fallback not in branches:
            branches.append(fallback)

    for branch in branches:
        for candidate in _github_candidates(target["path"]):
            url = (
                f"https://{_RAW_GITHUB_HOST}/{owner}/{repo}/"
                f"{quote(branch, safe='/')}/{quote(candidate, safe='/')}"
            )
            status, body = _http_get_text(url)
            if status == 200 and body:
                return _preview_from_markdown(
                    Path(candidate).name,
                    _decode_text(body),
                    "git",
                    _github_source_ref(owner, repo, branch, candidate),
                )
    raise SkillParseError(
        f"未在 GitHub 仓库 {owner}/{repo} 中找到 SKILL.md 或 README.md，请确认仓库公开且分支与路径正确。"
    )


def _fetch_direct_url(url: str) -> dict[str, Any]:
    """拉取公开 .md / .txt 直链并解析为预览结构。"""
    status, body = _http_get_text(url)
    if status == 404:
        raise SkillParseError("链接指向的文件不存在（404），请检查地址后重试。")
    if status != 200:
        raise SkillParseError(f"拉取失败（HTTP {status}），请稍后重试或改用本地上传导入。")
    if not body:
        raise SkillParseError("拉取到的内容为空，请确认链接指向纯文本技能文档。")
    filename = Path(unquote(urlparse(url).path)).name or "skill.md"
    return _preview_from_markdown(filename, _decode_text(body), "git", url)


def fetch_git_preview(command_or_url: str) -> dict[str, Any]:
    """解析粘贴内容并安全拉取，返回与 `SkillPreviewOut` 1:1 对齐的字典（只读不写库）。"""
    target = parse_git_command(command_or_url)
    if target["kind"] == "url":
        _assert_public_url(target["url"])
        return _fetch_direct_url(target["url"])
    return _fetch_github(target)


# --------------------------------------------------------------------------------------
# 六、技能库 CRUD 与目标绑定（路由层只做 HTTP 语义翻译）
# --------------------------------------------------------------------------------------

def list_skills() -> list[dict[str, Any]]:
    """技能库列表（`updated_at DESC, id DESC`）。"""
    return db_manager.list_skills()


def create_skill(payload: dict[str, Any]) -> dict[str, Any]:
    """新建 Skill（可选一步绑定目标），返回完整 `SkillOut` 结构。"""
    skill_id = db_manager.create_skill(
        name=payload.get("name", ""),
        instructions=payload.get("instructions", ""),
        description=payload.get("description") or "",
        source_type=payload.get("source_type") or "manual",
        source_ref=payload.get("source_ref") or "",
        bind_goal_id=payload.get("bind_goal_id"),
    )
    created = db_manager.get_skill(skill_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ValueError("Skill 创建失败，请稍后重试。")
    return created


def update_skill(skill_id: int, payload: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新 Skill，返回最新结构；不存在返回 None。"""
    fields = {
        key: payload[key]
        for key in ("name", "description", "instructions")
        if key in payload and payload[key] is not None
    }
    return db_manager.update_skill(skill_id, fields)


def delete_skill(skill_id: int) -> bool:
    """删除 Skill 并同步解绑全部目标，不存在返回 False。"""
    return db_manager.delete_skill(skill_id)


def list_goal_skills(goal_id: int) -> list[dict[str, Any]]:
    """返回目标下已绑定的 Skill 列表；目标不存在抛 `LookupError`。"""
    return db_manager.list_goal_skills(goal_id)


def replace_goal_skills(goal_id: int, skill_ids: list[int] | None) -> list[dict[str, Any]]:
    """单事务原子替换目标绑定列表（去重保序，超 2 个抛 `SkillLimitError`）。"""
    return db_manager.replace_goal_skills(goal_id, skill_ids)


def bind_goal_skill(goal_id: int, skill_id: int) -> dict[str, Any]:
    """一键绑定并激活（已绑定幂等），返回单条 `GoalSkillOut` 结构。"""
    return db_manager.bind_goal_skill(goal_id, skill_id)


def unbind_goal_skill(goal_id: int, skill_id: int) -> bool:
    """仅解绑，不删除 Skill 本体；未绑定返回 False。"""
    return db_manager.unbind_goal_skill(goal_id, skill_id)
