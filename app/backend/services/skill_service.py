"""Skill 服务层：本地文件纯内存解析引擎 + Git 命令 / GitHub 链接防限流安全拉取引擎。

职责边界（严格对齐 `docs/contracts/PHASE2_SKILLS_API.md` 与 `docs/contracts/V2_1_SKILL_PACKAGE_API.md`）：
1. 通道 ①：`.md` / `.txt` / `.json` / `.zip` 纯文本沙箱解析；ZIP 全程 `io.BytesIO` 内存读取，
   **绝不落盘、绝不读取或执行任何脚本 / 二进制**；
2. 通道 ②：粘贴 `git clone ...` / `github:owner/repo` / GitHub `tree`·`blob` 链接 / raw 直链时，
   优先拉取仓库归档整包（走 `github.com/{owner}/{repo}/archive/...`，绕开 GitHub API 60 次/小时限流），
   归档不可用时平滑回退 `raw.githubusercontent.com` 单文件拉取，
   并在每次请求与跳转前做 SSRF 硬拦截（私网 / 回环 / 链路本地一律 400）；
3. 通道 ③（V2.1 Skill 2.0）：整包多文件技能（`SKILL.md` + `references/*.md` + `commands/*.md`）
   先进入线程安全内存暂存表签发 `bundle_token`（预览只读不写盘），用户确认后一次性落地
   `data/skills/skill_<id>/` 托管目录，并提供只读浏览 / 路径安全校验接口；
4. 所有异常均为可翻译成通俗中文的业务异常（`SkillParseError` → 400、`SkillFetchError` → 502），
   绝不向上抛 500 堆栈，也绝不发真实公网请求给自动化测试。
"""

from __future__ import annotations

import io
import ipaddress
import json
import os
import re
import secrets
import shutil
import stat
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote, urljoin, urlparse

import httpx

from ..core import db_manager

# --------------------------------------------------------------------------------------
# 一、常量（与契约、Pydantic 模型保持同一套阈值）
# --------------------------------------------------------------------------------------

ALLOWED_UPLOAD_SUFFIXES = (".md", ".txt", ".json", ".zip")
MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 单文本文件 5MB 上限
MAX_ARCHIVE_BYTES = 20 * 1024 * 1024  # 完整技能包 ZIP / GitHub 归档 20MB 上限
MAX_ZIP_ENTRY_BYTES = 512 * 1024  # 单条 ZIP 文本条目上限，防 zip 炸弹
MAX_FETCH_BYTES = 512 * 1024  # 单次网络响应读取上限
MAX_INSTRUCTIONS_CHARS = db_manager.SKILL_INSTRUCTIONS_MAX
NEEDS_CONDENSE_CHARS = db_manager.SKILL_NEEDS_CONDENSE_CHARS
HTTP_TIMEOUT_SECONDS = 15.0
TREE_API_TIMEOUT_SECONDS = 8.0
ARCHIVE_TIMEOUT_SECONDS = 60.0
TREE_MAX_FETCH_FILES = 60
MAX_REDIRECTS = 3
USER_AGENT = "AIStudyCore/1.0 (local skill importer)"

# V2.1 Skill 2.0 完整技能包硬护栏
MAX_ROOT_SKILL_CHARS = 30_000  # 主纲 SKILL.md 未截断落盘上限
MAX_REFERENCE_FILES = 40  # 单包最多收录参考文档数
MAX_REFERENCE_BYTES = 200 * 1024  # 单份参考文档上限
MAX_PACKAGE_TEXT_BYTES = 2 * 1024 * 1024  # 整包文本总量上限
MAX_PACKAGE_SKILLS = 12  # 单仓库最多发现的 Skill 根数量（防异常大包）
MAX_COMMAND_FILES = 40  # 单包最多收录斜杠命令数
MAX_COMMAND_TEMPLATE_CHARS = 8_000  # 单条命令模板正文上限
STAGED_BUNDLE_TTL_SECONDS = 30 * 60  # 暂存令牌有效期 30 分钟
STAGED_BUNDLE_MAX = 16  # 内存暂存最多 16 份（LRU 淘汰最旧）

_GITHUB_HOSTS = ("github.com", "www.github.com")
_API_GITHUB_HOST = "api.github.com"
_RAW_GITHUB_HOST = "raw.githubusercontent.com"
_TEXT_SUFFIXES = (".md", ".txt")
_REFERENCE_SUFFIXES = (".md", ".txt")

# 严禁落盘 / 执行的脚本与二进制后缀（命中即记入 ignored_scripts 透明告知）
_SCRIPT_SUFFIXES = frozenset(
    {
        ".py",
        ".pyc",
        ".pyw",
        ".sh",
        ".bash",
        ".zsh",
        ".bat",
        ".cmd",
        ".ps1",
        ".psm1",
        ".exe",
        ".dll",
        ".so",
        ".dylib",
        ".bin",
        ".com",
        ".msi",
        ".jar",
        ".war",
        ".class",
        ".js",
        ".mjs",
        ".cjs",
        ".ts",
        ".tsx",
        ".jsx",
        ".rb",
        ".pl",
        ".php",
        ".vbs",
        ".scr",
        ".lnk",
        ".app",
        ".deb",
        ".rpm",
        ".dmg",
        ".iso",
        ".7z",
        ".rar",
    }
)

# 整包扫描时整体忽略的噪声目录（不区分大小写）
_SKIP_DIR_SEGMENTS = frozenset({".git", "__macosx", "node_modules", "tests", "dist", ".idea", ".vscode"})
_REFERENCE_DIR_NAMES = frozenset({"references", "examples", "templates", "docs"})

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_GITHUB_SHORTHAND_RE = re.compile(
    r"github:\s*([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)(?:#([A-Za-z0-9_./-]*))?",
    re.IGNORECASE,
)
_URL_RE = re.compile(r"https?://[^\s\"'<>`]+", re.IGNORECASE)
_BLOCKED_HOSTS = {"localhost", "localhost.localdomain", "ip6-localhost", "0.0.0.0", "[::]"}
_BLOCKED_SUFFIXES = (".local", ".localdomain", ".internal")

# 路由表行：| [references/xingce.md](references/xingce.md) | 行测政治理论、常识… |
_ROUTE_LINK_RE = re.compile(r"\[([^\]]*)\]\(([^)]+)\)")
_MD_REF_RE = re.compile(r"(?:\./)?(?:[\w.-]+/)*[\w.-]+\.md", re.IGNORECASE)
_H1_RE = re.compile(r"^#\s+(.+?)\s*$")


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


# --------------------------------------------------------------------------------------
# 三（续）、V2.1 Skill 2.0：整包纯内存解析引擎 + `bundle_token` 线程安全内存暂存表
# --------------------------------------------------------------------------------------

_STAGED_LOCK = threading.Lock()
_STAGED_BUNDLES: dict[str, dict[str, Any]] = {}


def _trim_staged_locked(now: float) -> None:
    """清理过期暂存包，并按 LRU 淘汰至上限（调用方必须已持有锁）。"""
    expired = [
        token
        for token, item in _STAGED_BUNDLES.items()
        if now - float(item.get("created_at") or 0.0) > STAGED_BUNDLE_TTL_SECONDS
    ]
    for token in expired:
        _STAGED_BUNDLES.pop(token, None)
    while len(_STAGED_BUNDLES) > STAGED_BUNDLE_MAX:
        oldest = min(
            _STAGED_BUNDLES,
            key=lambda key: float(_STAGED_BUNDLES[key].get("created_at") or 0.0),
        )
        _STAGED_BUNDLES.pop(oldest, None)


def _stage_bundle(bundle: dict[str, Any]) -> str:
    """把整包预览内容暂存进内存并签发随机 `bundle_token`（预览阶段绝不写磁盘）。"""
    now = time.time()
    payload = dict(bundle)
    payload["created_at"] = now
    with _STAGED_LOCK:
        _trim_staged_locked(now)
        token = secrets.token_urlsafe(12)
        while token in _STAGED_BUNDLES:  # pragma: no cover - 随机碰撞概率极低
            token = secrets.token_urlsafe(12)
        _STAGED_BUNDLES[token] = payload
        _trim_staged_locked(now)
    return token


def load_staged_bundle(token: str) -> dict[str, Any] | None:
    """按令牌读取暂存整包；过期或不存在返回 None。"""
    key = str(token or "").strip()
    if not key:
        return None
    now = time.time()
    with _STAGED_LOCK:
        _trim_staged_locked(now)
        return _STAGED_BUNDLES.get(key)


def discard_staged_bundle(token: str) -> None:
    """整包成功落盘后立刻释放暂存内存（幂等）。"""
    key = str(token or "").strip()
    if not key:
        return
    with _STAGED_LOCK:
        _STAGED_BUNDLES.pop(key, None)


def normalize_rel_path(raw: str) -> str:
    """规范化技能包内相对路径，并硬拦截绝对路径 / 盘符 / `..` 路径穿越。"""
    text = str(raw or "").replace("\\", "/").strip()
    if not text:
        raise SkillParseError("请提供要读取的文件路径，例如 references/xingce.md。")
    if text.startswith("/") or ":" in text.split("/")[0]:
        raise SkillParseError("文件路径不合法：技能包内只允许相对路径，禁止访问绝对路径或盘符。")
    parts = [item for item in text.split("/") if item not in ("", ".")]
    if not parts or any(item == ".." for item in parts):
        raise SkillParseError("文件路径不合法：禁止使用 .. 跨越技能包目录。")
    return "/".join(parts)


def _skill_root_rank(rel: str) -> int:
    """SKILL.md 优先级：`skills/<slug>/SKILL.md` > `skill/SKILL.md` > 根目录 > 其他嵌套。"""
    lowered = rel.lower()
    if lowered.startswith("skills/") and lowered.count("/") == 2:
        return 0
    if lowered == "skill/skill.md":
        return 1
    if lowered == "skill.md":
        return 2
    return 3


def _collect_bundle_entries(archive: zipfile.ZipFile) -> list[dict[str, Any]]:
    """扫描 ZIP 全部成员并分类：纯文本资料 / 脚本二进制（仅登记不落盘）。

    安全护栏：拒绝绝对路径、盘符、`..` 与符号链接；命中脚本后缀的成员一律不读取内容。
    """
    entries: list[dict[str, Any]] = []
    for info in archive.infolist():
        if info.is_dir():
            continue
        raw = str(info.filename or "").replace("\\", "/").strip()
        if not raw:
            continue
        mode = (info.external_attr >> 16) & 0xFFFF
        if stat.S_ISLNK(mode):
            continue
        parts = [item for item in raw.split("/") if item not in ("", ".")]
        if not parts or any(item == ".." for item in parts):
            continue
        if raw.startswith("/") or ":" in parts[0]:
            continue
        lowered_parts = [item.lower() for item in parts]
        if any(item in _SKIP_DIR_SEGMENTS for item in lowered_parts[:-1]):
            continue
        suffix = Path(parts[-1]).suffix.lower()
        entries.append(
            {
                "rel": "/".join(parts),
                "orig": "/".join(parts),
                "info": info,
                "kind": "script" if suffix in _SCRIPT_SUFFIXES else "text",
            }
        )
    entries.sort(key=lambda item: item["rel"].lower())
    return entries


def _strip_common_prefix(entries: list[dict[str, Any]]) -> str:
    """去掉全部成员公共的顶层目录外壳（如 GitHub archive 自带的 `repo-main/`）。"""
    if not entries:
        return ""
    tops = {item["rel"].split("/", 1)[0] for item in entries}
    if len(tops) != 1:
        return ""
    prefix = tops.pop()
    if any("/" not in item["rel"] for item in entries):
        return ""
    for item in entries:
        item["rel"] = item["rel"].split("/", 1)[1]
    return prefix


def _read_member_bytes(archive: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int) -> bytes:
    """在内存中读取单个成员，最多读 `limit` 字节（防压缩炸弹）。"""
    try:
        with archive.open(info) as handle:
            return handle.read(limit + 1)[:limit]
    except (RuntimeError, OSError, zipfile.BadZipFile) as exc:
        raise SkillParseError("ZIP 内的文本文件无法读取（可能已加密或损坏）。") from exc


def _parse_routing_hints(body: str) -> dict[str, str]:
    """解析 `SKILL.md` Markdown 路由表，提取「参考文件 → 触发场景」映射。"""
    hints: dict[str, str] = {}
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped.startswith("|"):
            continue
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 2 or not cells[1]:
            continue
        target = ""
        link = _ROUTE_LINK_RE.search(cells[0])
        if link:
            target = unquote(link.group(2))
        elif cells[0].lower().endswith(_REFERENCE_SUFFIXES):
            target = cells[0]
        target = target.replace("\\", "/").lstrip("./").strip()
        if not target or not target.lower().endswith(_REFERENCE_SUFFIXES):
            continue
        hint = cells[1].strip()[:160]
        hints.setdefault(target, hint)
        hints.setdefault(Path(target).name, hint)
    return hints


def _collect_bundle_references(
    archive: zipfile.ZipFile,
    entries: list[dict[str, Any]],
    root: str,
    hints: dict[str, str],
) -> list[dict[str, Any]]:
    """收集 Skill 根目录下纯文本参考文档（references / examples / templates 等同级子目录）。"""
    root_prefix = f"{root}/" if root else ""
    references: list[dict[str, Any]] = []
    used_bytes = 0
    for entry in entries:
        if entry["kind"] != "text":
            continue
        rel = entry["rel"]
        if root_prefix and not rel.startswith(root_prefix):
            continue
        inner = rel[len(root_prefix) :] if root_prefix else rel
        if not inner.lower().endswith(_REFERENCE_SUFFIXES):
            continue
        segments = [item for item in inner.split("/") if item]
        if len(segments) < 2:
            continue
        if segments[0].lower() == "commands":
            continue
        if len(references) >= MAX_REFERENCE_FILES:
            break
        raw = _read_member_bytes(archive, entry["info"], MAX_REFERENCE_BYTES)
        if used_bytes + len(raw) > MAX_PACKAGE_TEXT_BYTES:
            break
        used_bytes += len(raw)
        content = _decode_text(raw)
        if len(content) > MAX_REFERENCE_BYTES:
            content = content[:MAX_REFERENCE_BYTES]
        if not content.strip():
            continue
        title = (_first_heading(content) or Path(inner).stem)[:80]
        hint = hints.get(inner) or hints.get(Path(inner).name) or ""
        references.append(
            {
                "path": inner,
                "title": title,
                "hint": hint,
                "chars": len(content),
                "content": content,
            }
        )
    return references


def _collect_bundle_commands(
    archive: zipfile.ZipFile,
    entries: list[dict[str, Any]],
    root: str,
    reference_paths: list[str],
    single_skill: bool,
) -> list[dict[str, Any]]:
    """收集 `commands/*.md` 斜杠命令（含根级命令，按 skill 目录名前缀过滤）。"""
    root_prefix = f"{root}/" if root else ""
    slug = root.rsplit("/", 1)[-1].lower() if root else ""
    scoped: list[tuple[dict[str, Any], str]] = []
    for entry in entries:
        if entry["kind"] != "text":
            continue
        rel = entry["rel"]
        inner = ""
        if root_prefix and rel.startswith(root_prefix):
            inner = rel[len(root_prefix) :]
        elif rel.lower().startswith("commands/"):
            name = Path(rel).stem.lower()
            if single_skill or (slug and name.startswith(slug)):
                inner = rel
        if not inner:
            continue
        segments = [item for item in inner.split("/") if item]
        if len(segments) != 2 or segments[0].lower() != "commands":
            continue
        if not segments[1].lower().endswith(".md"):
            continue
        scoped.append((entry, segments[1]))

    commands: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry, filename in scoped:
        name = Path(filename).stem.strip()
        if not name or name in seen or len(commands) >= MAX_COMMAND_FILES:
            continue
        raw = _read_member_bytes(archive, entry["info"], MAX_COMMAND_TEMPLATE_CHARS * 4)
        meta, body = _split_frontmatter(_decode_text(raw))
        template = body.strip()[:MAX_COMMAND_TEMPLATE_CHARS]
        if not name or not template:
            continue
        preferred: list[str] = []
        for hit in _MD_REF_RE.findall(template):
            candidate = hit.replace("\\", "/").lstrip("./").strip()
            matched = next(
                (
                    path
                    for path in reference_paths
                    if path == candidate
                    or path.endswith(f"/{candidate}")
                    or Path(path).name == Path(candidate).name
                ),
                "",
            )
            if matched and matched not in preferred:
                preferred.append(matched)
        seen.add(name)
        description = (meta.get("description") or _first_heading(body) or f"按「{name}」模式作答")[:120]
        commands.append(
            {
                "name": name[:60],
                "description": description,
                "template": template,
                "preferred_references": preferred,
            }
        )
    return commands


def _read_plugin_manifest(archive: zipfile.ZipFile, entries: list[dict[str, Any]]) -> dict[str, Any]:
    """读取 `.claude-plugin/plugin.json` 清单，作为 frontmatter 缺失时的名称兜底。"""
    candidates = [
        entry
        for entry in entries
        if entry["kind"] == "text" and entry["rel"].lower().endswith("plugin.json")
    ]
    if not candidates:
        return {}
    candidates.sort(key=lambda item: (item["rel"].count("/"), item["rel"]))
    try:
        payload = json.loads(_decode_text(_read_member_bytes(archive, candidates[0]["info"], 64 * 1024)))
    except (json.JSONDecodeError, ValueError, SkillParseError):
        return {}
    if not isinstance(payload, dict):
        return {}
    result: dict[str, Any] = {}
    for key in ("displayName", "name", "description"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            result[key] = value.strip()
    return result


_CANDIDATE_FIELDS = (
    "subpath",
    "name",
    "description",
    "instructions",
    "raw_char_count",
    "truncated",
    "needs_condense",
    "is_bundle",
    "bundle_token",
    "reference_count",
    "command_count",
    "total_package_chars",
    "reference_files",
    "commands",
    "ignored_scripts",
)


def _parse_zip_bundle(
    filename: str,
    data: bytes,
    *,
    source_type: str = "upload",
    ref_builder: Callable[[str], str] | None = None,
    scope_prefix: str = "",
    strip_wrapper: bool = True,
) -> dict[str, Any] | None:
    """纯内存扫描整包，返回与 `SkillPreviewOut` 对齐的预览（只读不写盘）。

    未发现任何 `SKILL.md` 时返回 `None`，由调用方平滑回退旧版单文件解析，
    确保历史单文件 ZIP 行为与既有单测 100% 不变。
    """
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise SkillParseError("ZIP 文件已损坏或不是合法的压缩包。") from exc

    with archive:
        entries = _collect_bundle_entries(archive)
        if not entries:
            return None
        if strip_wrapper:
            _strip_common_prefix(entries)

        if scope_prefix:
            scope = scope_prefix.strip("/")
            scoped = [
                entry
                for entry in entries
                if entry["rel"] == scope or entry["rel"].startswith(f"{scope}/")
            ]
            if any(entry["rel"].lower().endswith("skill.md") for entry in scoped):
                entries = scoped

        all_script_rels = [entry["rel"] for entry in entries if entry["kind"] == "script"]
        text_entries = [entry for entry in entries if entry["kind"] == "text"]
        skill_entries = [
            entry for entry in text_entries if Path(entry["rel"]).name.lower() == "skill.md"
        ]
        if not skill_entries:
            return None
        skill_entries.sort(key=lambda item: (_skill_root_rank(item["rel"]), item["rel"].lower()))
        skill_entries = skill_entries[:MAX_PACKAGE_SKILLS]
        single_skill = len(skill_entries) == 1
        plugin_meta = _read_plugin_manifest(archive, text_entries)
        resolver: Callable[[str], str] = ref_builder or (
            lambda member: f"{filename} -> {member}"
        )

        candidates: list[dict[str, Any]] = []
        seen_roots: set[str] = set()
        for entry in skill_entries:
            rel = entry["rel"]
            root = rel.rsplit("/", 1)[0] if "/" in rel else ""
            if root in seen_roots:
                continue
            seen_roots.add(root)
            # 仅统计当前技能目录内部的脚本，不把仓库顶层的 install.sh / CI 构建脚本误报给用户
            skill_ignored_scripts = (
                [item for item in all_script_rels if item.startswith(f"{root}/")][:40]
                if root
                else all_script_rels[:40]
            )

            raw = _read_member_bytes(archive, entry["info"], MAX_ROOT_SKILL_CHARS * 4)
            meta, body = _split_frontmatter(_decode_text(raw))
            body = body.strip()
            if not body:
                continue
            root_chars = len(body)
            root_markdown = body[:MAX_ROOT_SKILL_CHARS]

            hints = _parse_routing_hints(body)
            references = _collect_bundle_references(archive, text_entries, root, hints)
            commands = _collect_bundle_commands(
                archive,
                text_entries,
                root,
                [item["path"] for item in references],
                single_skill,
            )
            is_bundle = bool(references) or bool(commands) or root_chars > MAX_INSTRUCTIONS_CHARS

            fallback_name = root.rsplit("/", 1)[-1] if root else Path(filename).stem
            name = meta.get("name") or plugin_meta.get("displayName") or plugin_meta.get("name")
            if not name:
                name = _first_heading(body) or fallback_name
            description = meta.get("description") or plugin_meta.get("description") or ""

            preview = _finalize_preview(
                name, description, body, source_type, resolver(entry["orig"])
            )
            total_chars = (
                root_chars
                + sum(item["chars"] for item in references)
                + sum(len(item["template"]) for item in commands)
            )
            preview.update(
                {
                    "subpath": root,
                    "is_bundle": is_bundle,
                    "bundle_token": "",
                    "reference_count": len(references),
                    "command_count": len(commands),
                    "total_package_chars": total_chars,
                    "reference_files": [
                        {
                            "path": item["path"],
                            "title": item["title"],
                            "hint": item["hint"],
                            "chars": item["chars"],
                        }
                        for item in references
                    ],
                    "commands": [
                        {"name": item["name"], "description": item["description"]}
                        for item in commands
                    ],
                    "ignored_scripts": skill_ignored_scripts,
                    "discovered_skills": [],
                    "_bundle": {
                        "name": preview["name"],
                        "description": preview["description"],
                        "subpath": root,
                        "root_markdown": root_markdown,
                        "root_chars": root_chars,
                        "references": references,
                        "commands": commands,
                        "ignored_scripts": skill_ignored_scripts,
                        "source_type": source_type,
                        "source_ref": preview["source_ref"],
                        "total_chars": total_chars,
                    },
                }
            )
            candidates.append(preview)

    if not candidates:
        return None

    for candidate in candidates:
        bundle = candidate.pop("_bundle", None)
        if candidate["is_bundle"] and bundle is not None:
            candidate["bundle_token"] = _stage_bundle(bundle)

    primary = dict(candidates[0])
    if len(candidates) > 1:
        primary["discovered_skills"] = [
            {field: item[field] for field in _CANDIDATE_FIELDS} for item in candidates
        ]
    return primary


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
    """解析上传的技能文件，返回与 `SkillPreviewOut` 1:1 对齐的字典（只读不写库）。

    `.zip` 走整包引擎（上限 20MB），未发现 `SKILL.md` 时平稳回退旧版单文件解析；
    单文本 `.md` / `.txt` / `.json` 仍维持 5MB 与原有全部校验。
    """
    safe_name = Path(str(filename or "skill.md").replace("\\", "/")).name or "skill.md"
    suffix = Path(safe_name).suffix.lower()
    if suffix not in ALLOWED_UPLOAD_SUFFIXES:
        raise SkillParseError("仅支持 .md / .txt / .json / .zip 格式的技能文件，请检查后重新上传。")
    if not data:
        raise SkillParseError("上传的文件是空的，请选择包含技能指令的文件。")
    if suffix == ".zip":
        if len(data) > MAX_ARCHIVE_BYTES:
            raise SkillParseError("ZIP 技能包超过 20MB 上限，请精简后再上传。")
        bundle = _parse_zip_bundle(safe_name, data)
        if bundle is not None:
            return bundle
        return _parse_zip(safe_name, data)
    if len(data) > MAX_UPLOAD_BYTES:
        raise SkillParseError("文件超过 5MB 上限，请精简内容后再上传。")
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
    """受限 GET：强制 15 秒超时、手动跟随最多 3 次跳转（每跳都重做 SSRF 校验）、限长读取。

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


def _http_get_binary(
    url: str,
    max_bytes: int = MAX_ARCHIVE_BYTES,
    *,
    timeout: float = ARCHIVE_TIMEOUT_SECONDS,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, bytes]:
    """受限二进制 GET（GitHub 归档包与 Trees API 专用）：HTTP/1.1 + 瞬时断流重试 1 次 + 逐跳 SSRF 校验 + 限长。

    跳转（如 `github.com` → `codeload.github.com`）由本函数手动跟随，每一跳都重做公网校验；
    `extra_headers` 仅用于首跳同源请求，跨主机跳转自动剥离避免泄露凭证头。
    """
    current = str(url or "").strip()
    origin_host = (urlparse(current).hostname or "").lower()
    for _ in range(MAX_REDIRECTS + 1):
        _assert_public_url(current)
        headers = {"User-Agent": USER_AGENT}
        if extra_headers and (urlparse(current).hostname or "").lower() == origin_host:
            headers.update(extra_headers)
        response = None
        for attempt in range(2):
            try:
                with httpx.Client(
                    http2=False,
                    timeout=timeout,
                    follow_redirects=False,
                    headers=headers,
                ) as client:
                    response = client.get(current)
                break
            except httpx.TimeoutException as exc:
                raise SkillFetchError("拉取仓库归档包超时，请稍后重试或改用本地上传。") from exc
            except httpx.HTTPError as exc:
                if attempt == 0:
                    continue
                raise SkillFetchError("无法下载仓库归档包，请检查网络或改用本地上传。") from exc
        assert response is not None
        if getattr(response, "is_redirect", False):
            location = str(response.headers.get("location", "")).strip()
            if not location:
                return int(response.status_code), b""
            current = urljoin(current, location)
            continue
        if int(response.status_code) != 200:
            return int(response.status_code), b""
        length = str(response.headers.get("content-length", "") or "").strip()
        if length.isdigit() and int(length) > max_bytes:
            return 0, b""
        return 200, bytes(response.content or b"")[:max_bytes]
    raise SkillFetchError("仓库归档链接跳转次数过多，已停止拉取。")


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


def _github_tree_url(owner: str, repo: str, branch: str) -> str:
    """拼装 GitHub 仓库递归目录树 API 地址（仅拉清单过滤图片，按需下载纯文本）。"""
    return (
        f"https://{_API_GITHUB_HOST}/repos/{owner}/{repo}/git/trees/"
        f"{quote(branch, safe='/')}?recursive=1"
    )


def _github_raw_url(owner: str, repo: str, branch: str, rel_path: str) -> str:
    """拼装 `raw.githubusercontent.com` 单文件直链。"""
    return (
        f"https://{_RAW_GITHUB_HOST}/{owner}/{repo}/"
        f"{quote(branch, safe='/')}/{quote(rel_path, safe='/')}"
    )


def _select_tree_skill_files(
    tree_items: list[dict[str, Any]],
    scope_prefix: str = "",
) -> tuple[list[str], list[str]] | None:
    """从 GitHub 文件树中精准筛选仅需下载的纯文本文件与技能内脚本标记（0 图片 / 0 二进制）。

    返回 `(text_paths_to_fetch, skill_scoped_script_markers)`；
    仓库内无 `SKILL.md` 时返回 `None` 交由后续兜底通道处理。
    """
    blobs: list[tuple[str, int]] = []
    for item in tree_items:
        if not isinstance(item, dict) or item.get("type") != "blob":
            continue
        raw_path = str(item.get("path") or "").replace("\\", "/").strip("/")
        if not raw_path:
            continue
        segments = [seg for seg in raw_path.split("/") if seg]
        if any(seg in (".", "..") or seg.lower() in _SKIP_DIR_SEGMENTS for seg in segments):
            continue
        size = int(item.get("size") or 0)
        blobs.append((raw_path, size))

    if scope_prefix:
        scope = scope_prefix.strip("/")
        scoped = [
            item for item in blobs if item[0] == scope or item[0].startswith(f"{scope}/")
        ]
        if any(Path(path).name.lower() == "skill.md" for path, _ in scoped):
            blobs = scoped

    skill_paths = [path for path, _ in blobs if Path(path).name.lower() == "skill.md"]
    if not skill_paths:
        return None
    skill_paths.sort(key=lambda rel: (_skill_root_rank(rel), rel.lower()))
    skill_paths = skill_paths[:MAX_PACKAGE_SKILLS]
    skill_roots = list(
        dict.fromkeys(rel.rsplit("/", 1)[0] if "/" in rel else "" for rel in skill_paths)
    )
    single_skill = len(skill_roots) == 1

    selected: list[str] = []
    seen: set[str] = set()
    total_bytes = 0
    script_markers: list[str] = []

    def _add_text(rel: str, size: int, limit: int) -> None:
        nonlocal total_bytes
        if rel in seen or len(selected) >= TREE_MAX_FETCH_FILES:
            return
        if size > limit or (size > 0 and total_bytes + size > MAX_PACKAGE_TEXT_BYTES):
            return
        seen.add(rel)
        selected.append(rel)
        total_bytes += max(size, 0)

    # 1. 必选：所有 SKILL.md 主纲 + plugin.json 清单
    size_map = dict(blobs)
    for rel in skill_paths:
        _add_text(rel, size_map.get(rel, 0), MAX_ROOT_SKILL_CHARS * 4)
    for rel, size in blobs:
        lower = rel.lower()
        if lower in (".claude-plugin/plugin.json", "plugin.json") or lower.endswith(
            "/.claude-plugin/plugin.json"
        ):
            _add_text(rel, size, 64 * 1024)

    # 2. 按需：仅选各技能根下的参考文档与斜杠命令（彻底跳过 assets/*.png 等所有图片与无关文档）
    ignored_root_docs = {
        "skill.md",
        "readme.md",
        "changelog.md",
        "license.md",
        "contributing.md",
        "code_of_conduct.md",
    }
    for rel, size in blobs:
        suffix = Path(rel).suffix.lower()
        if suffix in _SCRIPT_SUFFIXES:
            for root in skill_roots:
                if not root or rel.startswith(f"{root}/"):
                    if rel not in script_markers and len(script_markers) < 40:
                        script_markers.append(rel)
                    break
            continue
        if suffix not in _REFERENCE_SUFFIXES:
            continue

        matched = False
        for root in skill_roots:
            prefix = f"{root}/" if root else ""
            if prefix and not rel.startswith(prefix):
                continue
            inner = rel[len(prefix) :] if prefix else rel
            segs = [seg for seg in inner.split("/") if seg]
            if not segs:
                continue
            top = segs[0].lower()
            if top in _REFERENCE_DIR_NAMES:
                matched = True
                break
            if top == "commands" or (len(segs) >= 3 and top == ".claude" and segs[1].lower() == "commands"):
                matched = True
                break
            if len(segs) == 1 and segs[0].lower() not in ignored_root_docs:
                matched = True
                break
        if not matched and single_skill:
            top_segs = [seg for seg in rel.split("/") if seg]
            if top_segs and (
                top_segs[0].lower() == "commands"
                or (
                    len(top_segs) >= 3
                    and top_segs[0].lower() == ".claude"
                    and top_segs[1].lower() == "commands"
                )
            ):
                matched = True
        if matched:
            _add_text(rel, size, MAX_REFERENCE_BYTES)

    return selected, script_markers


def _try_github_tree(target: dict[str, str]) -> dict[str, Any] | None:
    """优先走 GitHub Trees API 仅拉取所需 Markdown（0 图片下载、3~6 秒极速完成）。

    遇到 403/429 限流、树被截断或任何异常时静默返回 `None`，由归档整包通道无缝接管。
    """
    owner, repo = target["owner"], target["repo"]
    branches = [target["branch"]] if target["branch"] else []
    for fallback in ("main", "master"):
        if fallback not in branches:
            branches.append(fallback)
    raw_path = str(target.get("path") or "").strip("/")
    scope = raw_path if raw_path and not raw_path.lower().endswith(_TEXT_SUFFIXES) else ""

    api_headers = {"Accept": "application/vnd.github+json"}
    gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
    if gh_token:
        api_headers["Authorization"] = f"Bearer {gh_token}"

    for branch in branches:
        try:
            status, body = _http_get_binary(
                _github_tree_url(owner, repo, branch),
                max_bytes=2 * 1024 * 1024,
                timeout=TREE_API_TIMEOUT_SECONDS,
                extra_headers=api_headers,
            )
        except Exception:  # noqa: BLE001 - 限流/离线/假客户端一律静默回退归档整包
            return None
        if status in (403, 429):
            return None
        if status != 200 or not body:
            continue
        try:
            payload = json.loads(_decode_text(body))
        except (json.JSONDecodeError, ValueError, SkillParseError):
            return None
        if not isinstance(payload, dict) or payload.get("truncated"):
            return None
        tree_items = payload.get("tree")
        if not isinstance(tree_items, list):
            return None

        picked = _select_tree_skill_files(tree_items, scope)
        if picked is None:
            continue
        text_paths, script_markers = picked
        if not text_paths:
            continue

        def _fetch_one(rel_path: str) -> tuple[str, bytes | None]:
            try:
                file_status, file_body = _http_get_binary(
                    _github_raw_url(owner, repo, branch, rel_path),
                    max_bytes=MAX_REFERENCE_BYTES,
                    timeout=HTTP_TIMEOUT_SECONDS,
                )
            except Exception:  # noqa: BLE001
                return rel_path, None
            return (rel_path, file_body) if file_status == 200 and file_body else (rel_path, None)

        fetched: dict[str, bytes] = {}
        workers = min(6, max(len(text_paths), 1))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for rel_path, content in pool.map(_fetch_one, text_paths):
                if content is not None:
                    fetched[rel_path] = content

        if not any(Path(path).name.lower() == "skill.md" for path in fetched):
            return None

        # 复用 `_parse_zip_bundle` 全套解析/路由提示/暂存管线（零逻辑重复）
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as mem_zip:
            for rel_path, content in fetched.items():
                mem_zip.writestr(rel_path, content)
            for script_path in script_markers:
                mem_zip.writestr(script_path, b"")
        try:
            preview = _parse_zip_bundle(
                f"{owner}-{repo}-{branch}.zip",
                buf.getvalue(),
                source_type="git",
                ref_builder=lambda member, b=branch: f"github:{owner}/{repo}#{b}/{member}",
                scope_prefix=scope,
                strip_wrapper=False,
            )
        except SkillParseError:
            return None
        if preview is not None:
            return preview
    return None


def _github_archive_url(owner: str, repo: str, branch: str) -> str:
    """拼装 GitHub 仓库归档包直链（绕开 REST API 60 次/小时匿名限流）。"""
    return (
        f"https://{_GITHUB_HOSTS[0]}/{owner}/{repo}/archive/refs/heads/"
        f"{quote(branch, safe='/')}.zip"
    )


def _try_github_archive(target: dict[str, str]) -> dict[str, Any] | None:
    """尝试整包拉取 GitHub 仓库归档；任何失败（非 200 / 非 ZIP / 网络异常）都返回 None 触发回退。

    `tree/<branch>/<subdir>` 链接会把扫描范围收敛到该子目录内。
    """
    owner, repo = target["owner"], target["repo"]
    branches = [target["branch"]] if target["branch"] else []
    for fallback in ("main", "master"):
        if fallback not in branches:
            branches.append(fallback)
    raw_path = str(target.get("path") or "").strip("/")
    scope = raw_path if raw_path and not raw_path.lower().endswith(_TEXT_SUFFIXES) else ""

    for branch in branches:
        try:
            status, body = _http_get_binary(_github_archive_url(owner, repo, branch))
        except (SkillFetchError, SkillParseError):
            return None
        except Exception:  # noqa: BLE001 - 假客户端 / 上游不兼容时一律平滑回退单文件拉取
            return None
        if status != 200 or not body or len(body) > MAX_ARCHIVE_BYTES or not body.startswith(b"PK"):
            continue
        try:
            preview = _parse_zip_bundle(
                f"{owner}-{repo}-{branch}.zip",
                body,
                source_type="git",
                ref_builder=lambda member, b=branch: f"github:{owner}/{repo}#{b}/{member}",
                scope_prefix=scope,
            )
        except SkillParseError:
            continue
        if preview is not None:
            return preview
    return None


def _fetch_github_raw(target: dict[str, str]) -> dict[str, Any]:
    """直接拼 `raw.githubusercontent.com` 拉取单个文件，绕开 GitHub API 匿名限流。"""
    owner, repo = target["owner"], target["repo"]
    branches = [target["branch"]] if target["branch"] else []
    for fallback in ("main", "master"):
        if fallback not in branches:
            branches.append(fallback)

    for branch in branches:
        for candidate in _github_candidates(target["path"]):
            url = _github_raw_url(owner, repo, branch, candidate)
            status, body = _http_get_text(url)
            if status == 200 and body:
                return _preview_from_markdown(
                    Path(candidate).name,
                    _decode_text(body),
                    "git",
                    _github_source_ref(owner, repo, branch, candidate),
                )

    # 兼容 `skills/<repo>/SKILL.md` 布局的仓库（仅在常规候选全部落空后补试）
    for branch in branches:
        for extra in (f"skills/{repo}/SKILL.md", f"skills/{repo}/skill/SKILL.md"):
            url = _github_raw_url(owner, repo, branch, extra)
            status, body = _http_get_text(url)
            if status == 200 and body:
                return _preview_from_markdown(
                    Path(extra).name,
                    _decode_text(body),
                    "git",
                    _github_source_ref(owner, repo, branch, extra),
                )

    raise SkillParseError(
        f"未在 GitHub 仓库 {owner}/{repo} 中找到 SKILL.md 或 README.md，请确认仓库公开且分支与路径正确。"
    )


def _fetch_github(target: dict[str, str]) -> dict[str, Any]:
    """仓库 / 目录链接优先走 Trees API 零图片极速拉取，限流或失败时平滑降级归档整包与单文件 raw。"""
    path = str(target.get("path") or "")
    if not (path and path.lower().endswith(_TEXT_SUFFIXES)):
        tree_preview = _try_github_tree(target)
        if tree_preview is not None:
            return tree_preview
        archive_preview = _try_github_archive(target)
        if archive_preview is not None:
            return archive_preview
    return _fetch_github_raw(target)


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
# 六、技能库 CRUD、完整包托管目录与只读浏览（路由层只做 HTTP 语义翻译）
# --------------------------------------------------------------------------------------

ROOT_SKILL_FILENAME = "SKILL.md"
PACKAGE_MANIFEST_NAME = "package.json"
PACKAGE_SCHEMA_VERSION = "2.0"


def _skills_root() -> Path:
    """完整包托管根目录（动态遵循 `AI_STUDY_DATA_DIR`，保障 pytest 100% 隔离）。"""
    return db_manager.get_data_dir() / "skills"


def _skill_dir(skill_id: int) -> Path:
    """单个 Skill 的托管目录：`<data>/skills/skill_<id>/`。"""
    return _skills_root() / f"skill_{int(skill_id)}"


def _read_package_meta(skill_id: int) -> dict[str, Any] | None:
    """读取 `package.json` 托管清单；目录 / 清单缺失或损坏时静默返回 None（单文本 Skill 零打扰）。"""
    directory = _skill_dir(skill_id)
    if not directory.is_dir():
        return None
    manifest = directory / PACKAGE_MANIFEST_NAME
    if not manifest.is_file():
        return None
    try:
        payload = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    for key in ("references", "commands", "ignored_scripts"):
        if not isinstance(payload.get(key), list):
            payload[key] = []
    return payload


def _write_manifest(directory: Path, manifest: dict[str, Any]) -> None:
    """把托管清单以 UTF-8 + LF 原子写入磁盘。"""
    (directory / PACKAGE_MANIFEST_NAME).write_bytes(
        json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    )


def _enrich_skill(skill: dict[str, Any]) -> dict[str, Any]:
    """给单条 Skill 附带完整包透明字段；托管目录缺失时全部回落默认值（零异常）。"""
    enriched = dict(skill)
    meta = _read_package_meta(int(skill.get("id") or 0))
    references = list(meta.get("references") or []) if meta else []
    commands = list(meta.get("commands") or []) if meta else []
    enriched["is_bundle"] = bool(meta)
    enriched["reference_count"] = len(references)
    enriched["command_count"] = len(commands)
    enriched["total_package_chars"] = int(meta.get("total_chars") or 0) if meta else 0
    enriched["commands"] = [
        {
            "name": str(item.get("name") or ""),
            "description": str(item.get("description") or ""),
        }
        for item in commands
        if isinstance(item, dict) and str(item.get("name") or "").strip()
    ]
    return enriched


def get_skill_enriched(skill_id: int) -> dict[str, Any] | None:
    """读取单个 Skill 并附带完整包透明字段；不存在返回 None。"""
    skill = db_manager.get_skill(skill_id)
    if skill is None:
        return None
    return _enrich_skill(skill)


def list_skills() -> list[dict[str, Any]]:
    """技能库列表（`updated_at DESC, id DESC`），自动附带完整包摘要字段。"""
    return [_enrich_skill(item) for item in db_manager.list_skills()]


def list_goal_skills(goal_id: int) -> list[dict[str, Any]]:
    """返回目标下已绑定的 Skill 列表（含完整包摘要）；目标不存在抛 `LookupError`。"""
    bindings = db_manager.list_goal_skills(goal_id)
    for item in bindings:
        skill = item.get("skill")
        if isinstance(skill, dict):
            item["skill"] = _enrich_skill(skill)
    return bindings


def _persist_bundle(skill_id: int, bundle: dict[str, Any]) -> None:
    """把内存暂存的完整包原子落地到 `skills/skill_<id>/`（先写临时目录再改名）。"""
    skills_root = _skills_root()
    skills_root.mkdir(parents=True, exist_ok=True)
    final_dir = _skill_dir(skill_id)
    tmp_dir = final_dir.with_name(f"{final_dir.name}.tmp")
    shutil.rmtree(tmp_dir, ignore_errors=True)
    tmp_dir.mkdir(parents=True, exist_ok=False)
    try:
        (tmp_dir / ROOT_SKILL_FILENAME).write_bytes(
            str(bundle.get("root_markdown") or "").encode("utf-8")
        )
        for ref in bundle.get("references") or []:
            rel = normalize_rel_path(str(ref.get("path") or ""))
            target = tmp_dir.joinpath(*rel.split("/"))
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(str(ref.get("content") or "").encode("utf-8"))
        manifest = {
            "schema_version": PACKAGE_SCHEMA_VERSION,
            "name": str(bundle.get("name") or ""),
            "description": str(bundle.get("description") or ""),
            "subpath": str(bundle.get("subpath") or ""),
            "source_type": str(bundle.get("source_type") or "upload"),
            "source_ref": str(bundle.get("source_ref") or ""),
            "root_chars": int(bundle.get("root_chars") or 0),
            "total_chars": int(bundle.get("total_chars") or 0),
            "installed_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime()),
            "references": [
                {
                    "path": str(item.get("path") or ""),
                    "title": str(item.get("title") or ""),
                    "hint": str(item.get("hint") or ""),
                    "chars": int(item.get("chars") or 0),
                }
                for item in bundle.get("references") or []
            ],
            "commands": [
                {
                    "name": str(item.get("name") or ""),
                    "description": str(item.get("description") or ""),
                    "template": str(item.get("template") or ""),
                    "preferred_references": list(item.get("preferred_references") or []),
                }
                for item in bundle.get("commands") or []
            ],
            "ignored_scripts": [str(item) for item in bundle.get("ignored_scripts") or []],
        }
        _write_manifest(tmp_dir, manifest)
        if final_dir.exists():
            shutil.rmtree(final_dir, ignore_errors=True)
        tmp_dir.rename(final_dir)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


def _sync_root_markdown(skill_id: int, instructions: str) -> None:
    """`instructions` 被更新且托管目录存在时，同步覆写 `SKILL.md` 并刷新清单字数。"""
    directory = _skill_dir(skill_id)
    if not directory.is_dir():
        return
    text = str(instructions or "")
    (directory / ROOT_SKILL_FILENAME).write_bytes(text.encode("utf-8"))
    meta = _read_package_meta(skill_id) or {}
    references = list(meta.get("references") or [])
    commands = list(meta.get("commands") or [])
    meta.setdefault("schema_version", PACKAGE_SCHEMA_VERSION)
    meta["root_chars"] = len(text)
    meta["total_chars"] = (
        len(text)
        + sum(int(item.get("chars") or 0) for item in references)
        + sum(len(str(item.get("template") or "")) for item in commands)
    )
    meta.setdefault("references", references)
    meta.setdefault("commands", commands)
    meta.setdefault("ignored_scripts", [])
    _write_manifest(directory, meta)


def create_skill(payload: dict[str, Any]) -> dict[str, Any]:
    """新建 Skill（可选一步绑定目标）；携带有效 `bundle_token` 时同步落地整包文件。"""
    token = str(payload.get("bundle_token") or "").strip()
    bundle = load_staged_bundle(token) if token else None
    if token and bundle is None:
        raise SkillParseError(
            "这次技能包的安装凭证已过期（有效期 30 分钟），请重新上传或重新拉取后再确认安装。"
        )

    skill_id = db_manager.create_skill(
        name=payload.get("name", ""),
        instructions=payload.get("instructions", ""),
        description=payload.get("description") or "",
        source_type=payload.get("source_type") or "manual",
        source_ref=payload.get("source_ref") or "",
        bind_goal_id=payload.get("bind_goal_id"),
    )
    if bundle is not None:
        try:
            _persist_bundle(skill_id, bundle)
        except Exception as exc:
            shutil.rmtree(_skill_dir(skill_id), ignore_errors=True)
            db_manager.delete_skill(skill_id)
            raise SkillParseError(
                "技能包文件写入失败，已回滚本次安装，请重试或改用单个 Markdown 文件导入。"
            ) from exc
        discard_staged_bundle(token)

    created = get_skill_enriched(skill_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ValueError("Skill 创建失败，请稍后重试。")
    return created


def update_skill(skill_id: int, payload: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新 Skill，返回最新结构；不存在返回 None。完整包同步刷新 `SKILL.md`。"""
    fields = {
        key: payload[key]
        for key in ("name", "description", "instructions")
        if key in payload and payload[key] is not None
    }
    updated = db_manager.update_skill(skill_id, fields)
    if updated is None:
        return None
    if "instructions" in fields:
        _sync_root_markdown(skill_id, str(fields["instructions"]))
    return get_skill_enriched(skill_id)


def delete_skill(skill_id: int) -> bool:
    """删除 Skill 并同步解绑全部目标与清理托管目录，不存在返回 False。"""
    deleted = db_manager.delete_skill(skill_id)
    if deleted:
        shutil.rmtree(_skill_dir(skill_id), ignore_errors=True)
    return deleted


def replace_goal_skills(goal_id: int, skill_ids: list[int] | None) -> list[dict[str, Any]]:
    """单事务原子替换目标绑定列表（去重保序，超 2 个抛 `SkillLimitError`）。"""
    db_manager.replace_goal_skills(goal_id, skill_ids)
    return list_goal_skills(goal_id)


def bind_goal_skill(goal_id: int, skill_id: int) -> dict[str, Any]:
    """一键绑定并激活（已绑定幂等），返回单条 `GoalSkillOut` 结构。"""
    binding = db_manager.bind_goal_skill(goal_id, skill_id)
    skill = binding.get("skill")
    if isinstance(skill, dict):
        binding["skill"] = _enrich_skill(skill)
    return binding


def unbind_goal_skill(goal_id: int, skill_id: int) -> bool:
    """仅解绑，不删除 Skill 本体；未绑定返回 False。"""
    return db_manager.unbind_goal_skill(goal_id, skill_id)


def load_skill_package_index(skill_id: int) -> dict[str, Any] | None:
    """读取完整包主纲与文件索引（**不含参考文档正文**，供 AI 打分后按需精准翻书）。"""
    meta = _read_package_meta(skill_id)
    if meta is None:
        return None
    root_file = _skill_dir(skill_id) / ROOT_SKILL_FILENAME
    try:
        root_markdown = root_file.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        root_markdown = ""
    return {
        "skill_id": int(skill_id),
        "name": str(meta.get("name") or ""),
        "description": str(meta.get("description") or ""),
        "root_markdown": root_markdown,
        "root_chars": int(meta.get("root_chars") or len(root_markdown)),
        "total_chars": int(meta.get("total_chars") or 0),
        "references": [
            {
                "path": str(item.get("path") or ""),
                "title": str(item.get("title") or ""),
                "hint": str(item.get("hint") or ""),
                "chars": int(item.get("chars") or 0),
            }
            for item in meta.get("references") or []
            if isinstance(item, dict) and str(item.get("path") or "").strip()
        ],
        "commands": [
            {
                "name": str(item.get("name") or ""),
                "description": str(item.get("description") or ""),
                "template": str(item.get("template") or ""),
                "preferred_references": list(item.get("preferred_references") or []),
            }
            for item in meta.get("commands") or []
            if isinstance(item, dict) and str(item.get("name") or "").strip()
        ],
        "ignored_scripts": [str(item) for item in meta.get("ignored_scripts") or []],
    }


def get_skill_package_files(skill_id: int) -> dict[str, Any]:
    """返回完整包只读浏览索引；单文本 Skill 回落为空清单，Skill 不存在抛 `LookupError`。"""
    skill = db_manager.get_skill(skill_id)
    if skill is None:
        raise LookupError("该 Skill 不存在，可能已被删除。")
    index = load_skill_package_index(skill_id)
    if index is None:
        char_count = len(str(skill.get("instructions") or ""))
        return {
            "skill_id": int(skill_id),
            "is_bundle": False,
            "root_chars": char_count,
            "total_chars": char_count,
            "references": [],
            "commands": [],
            "ignored_scripts": [],
        }
    return {
        "skill_id": int(skill_id),
        "is_bundle": True,
        "root_chars": index["root_chars"],
        "total_chars": index["total_chars"],
        "references": index["references"],
        "commands": index["commands"],
        "ignored_scripts": index["ignored_scripts"],
    }


def read_skill_package_file(skill_id: int, rel_path: str) -> dict[str, Any]:
    """读取技能包内单份文件正文；路径越界抛 `SkillParseError`(400)，文件不存在抛 `LookupError`(404)。"""
    skill = db_manager.get_skill(skill_id)
    if skill is None:
        raise LookupError("该 Skill 不存在，可能已被删除。")
    index = load_skill_package_index(skill_id)
    if index is None:
        raise SkillParseError("该 Skill 是单文本技能，没有可浏览的整包参考文件。")

    safe_rel = normalize_rel_path(rel_path)
    whitelist = {ROOT_SKILL_FILENAME, PACKAGE_MANIFEST_NAME}
    for item in index["references"]:
        try:
            whitelist.add(normalize_rel_path(item["path"]))
        except SkillParseError:  # pragma: no cover - 落盘时已校验，防御性跳过
            continue
    if safe_rel not in whitelist:
        raise SkillParseError("请求的文件不在该技能包的浏览白名单内，请先从文件清单中选择。")

    base = _skill_dir(skill_id)
    try:
        resolved_base = base.resolve()
        resolved = base.joinpath(*safe_rel.split("/")).resolve()
    except OSError as exc:
        raise LookupError("该文件不存在或已被清理，请重新安装技能包。") from exc
    if resolved != resolved_base and resolved_base not in resolved.parents:
        raise SkillParseError("文件路径不合法：禁止跨越技能包目录。")
    if not resolved.is_file():
        raise LookupError("该文件不存在或已被清理，请重新安装技能包。")

    try:
        content = resolved.read_text(encoding="utf-8", errors="ignore")
    except OSError as exc:  # pragma: no cover - 极端磁盘异常兜底
        raise LookupError("该文件暂时无法读取，请重试。") from exc

    if safe_rel == ROOT_SKILL_FILENAME:
        title = index["name"] or _first_heading(content) or ROOT_SKILL_FILENAME
    elif safe_rel == PACKAGE_MANIFEST_NAME:
        title = PACKAGE_MANIFEST_NAME
    else:
        title = next(
            (item["title"] for item in index["references"] if item["path"] == safe_rel), ""
        ) or _first_heading(content)
    return {
        "path": safe_rel,
        "title": title,
        "chars": len(content),
        "content": content,
    }
