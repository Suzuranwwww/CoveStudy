"""学习舱资料服务：本地文件校验、字幕自动探测、WebVTT 转换与 0 Token 上下文抽取。

职责（严格对齐 `docs/contracts/PHASE3_CABIN_API.md` 第二节）：
1. 资料登记前的白名单校验（视频 / PDF 本地文件、网页 `http(s)` 协议拦截）与标题自动推导；
2. 同目录外挂字幕自动探测（`.vtt` → `.srt` → `.zh.vtt` → `.zh.srt`）与手动指定校验；
3. `.srt` 在**内存中**实时转标准 `WEBVTT`（逗号时间戳换小数点、去序号行、补头部）；
4. `.srt` / `.vtt` 容错解析为结构化片段，按时间窗抽取纯文本（硬控 ≤ 1800 字，句末干净截断）；
5. `pypdf` 逐页文本抽取与扫描页识别 `is_scanned_hint`，加密 / 损坏 PDF 优雅降级绝不抛 500；
6. 资料与笔记的业务编排：去重友好登记、断点进度、锚点标签格式化与删除保护。

安全铁律：本模块**不接收任何来自前端的任意路径参数**，流式播放与字幕只读数据库登记的路径。
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..core import db_manager

try:  # pypdf 缺失时后端仍可正常启动，仅 PDF 抽取优雅降级
    from pypdf import PdfReader
except ImportError:  # pragma: no cover - 依赖已写入 requirements.txt
    PdfReader = None  # type: ignore[assignment]


# --------------------------------------------------------------------------------------
# 一、常量：扩展名白名单、MIME 映射与抽取阈值
# --------------------------------------------------------------------------------------

VIDEO_EXTENSIONS: tuple[str, ...] = (".mp4", ".m4v", ".webm", ".mov", ".mkv", ".ogg")
SUBTITLE_EXTENSIONS: tuple[str, ...] = (".srt", ".vtt")
# 同目录字幕自动探测顺序（显式指定优先，此顺序仅在未指定时生效）
SUBTITLE_PROBE_ORDER: tuple[str, ...] = (".vtt", ".srt", ".zh.vtt", ".zh.srt")

# 显式 MIME 映射表：规避 Windows 注册表错乱导致浏览器拒绝播放/预览
MEDIA_TYPE_MAP: dict[str, str] = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".ogg": "video/ogg",
    ".pdf": "application/pdf",
}

CONTEXT_TEXT_LIMIT = 1800
CONTEXT_MAX_SEGMENTS = 60
VIDEO_WINDOW_DEFAULT = 90.0
VIDEO_WINDOW_MIN = 10.0
VIDEO_WINDOW_MAX = 300.0
PDF_WINDOW_DEFAULT = 1
PDF_WINDOW_MAX = 2
PDF_SCANNED_MIN_CHARS = 25
PDF_RANGE_MAX_PAGES = 30
PDF_RANGE_TEXT_LIMIT = 6000

HANDOUT_BINDINGS_SETTING_KEY = "cabin.handout_bindings"
SUMMARY_SETTING_PREFIX = "cabin.summary."
# 本软件托管的离线转写字幕目录名（`get_data_dir() / "transcripts"`，红线 T-05）
TRANSCRIPTS_DIR_NAME = "transcripts"

# Phase 3 · T3.2a 网页净化规则（0 改表：域名自定义覆盖存 app_settings["cabin.purify_rules"]）
PURIFY_RULES_SETTING_KEY = "cabin.purify_rules"
PURIFY_DOMAIN_CSS_MAX = 4000
PURIFY_DOMAIN_MAX_RULES = 50
PURIFY_DOMAIN_RE = re.compile(r"^[a-z0-9.-]{1,120}$")

_SENTENCE_ENDS = "。！？；…!?;.\n"
_TIME_LINE_RE = re.compile(r"(\d{1,3}:\d{2}(?::\d{2})?)[,.](\d{1,3})")
_TS_TOKEN_RE = re.compile(r"\d{1,3}:\d{2}(?::\d{2})?[.,]\d{1,3}")
_INLINE_TAG_RE = re.compile(r"<[^>]{1,32}>|\{\\[^}]{0,32}\}")


class ResourceValidationError(ValueError):
    """资料登记 / 更新参数不合法（路由层翻译成 HTTP 400 通俗中文提示）。"""


class ResourceNotFoundError(LookupError):
    """资料、字幕或学习目标不存在（路由层翻译成 HTTP 404 通俗中文提示）。"""


# --------------------------------------------------------------------------------------
# 二、通用小工具
# --------------------------------------------------------------------------------------

def _clean(value: Any) -> str:
    """去首尾空白转文本，空值返回空串。"""
    if value is None:
        return ""
    return str(value).strip()


def _now_str() -> str:
    """当前本地时间字符串（与数据库时间戳格式严格一致）。"""
    return datetime.now().strftime(db_manager.DATETIME_FMT)


def _clamp(value: float, low: float, high: float) -> float:
    """把数值钳位到 `[low, high]` 区间。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = low
    return min(max(number, low), high)


def format_time_label(seconds: Any) -> str:
    """把秒数格式化为 `MM:SS`（≥ 1 小时自动升级为 `HH:MM:SS`），四舍五入到整秒。"""
    try:
        total = int(math.floor(float(seconds or 0) + 0.5))
    except (TypeError, ValueError):
        total = 0
    total = max(total, 0)
    hours, remainder = divmod(total, 3600)
    mins, secs = divmod(remainder, 60)
    if hours:
        return f"{hours:02d}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def format_anchor_label(anchor_type: str, anchor_value: Any) -> str:
    """按锚点类型格式化展示标签：时间 → `MM:SS`，页码 → `第 N 页`，其余留空。"""
    if anchor_type == "time":
        return format_time_label(anchor_value)
    if anchor_type == "page":
        try:
            page = int(math.floor(float(anchor_value or 0) + 0.5))
        except (TypeError, ValueError):
            page = 1
        return f"第 {max(page, 1)} 页"
    return ""


def _truncate_text(text: str, limit: int = CONTEXT_TEXT_LIMIT) -> str:
    """把长文本干净截断到 `limit` 字以内，优先落在句末标点或换行处。"""
    if len(text) <= limit:
        return text
    head = text[:limit]
    cut = max(head.rfind(ch) for ch in _SENTENCE_ENDS)
    if cut >= limit // 2:
        return head[: cut + 1]
    return head[: limit - 1].rstrip() + "…"


def media_type_for(path: Path | str) -> str:
    """按扩展名返回显式 MIME（未知后缀回退 `application/octet-stream`）。"""
    suffix = Path(str(path)).suffix.lower()
    return MEDIA_TYPE_MAP.get(suffix, "application/octet-stream")


# --------------------------------------------------------------------------------------
# 三、登记前的白名单校验与标题推导
# --------------------------------------------------------------------------------------

def _ensure_local_file(raw_path: Any, extensions: tuple[str, ...], kind_label: str) -> Path:
    """校验本地文件后缀白名单与存在性，返回绝对路径（失败抛中文 `ResourceValidationError`）。"""
    text = _clean(raw_path)
    if not text:
        raise ResourceValidationError(f"请填写{kind_label}的文件完整路径。")
    try:
        path = Path(text).expanduser()
    except (OSError, ValueError) as exc:
        raise ResourceValidationError(f"{kind_label}路径格式不正确，请重新选择文件。") from exc

    suffix = path.suffix.lower()
    if suffix not in extensions:
        allowed = " / ".join(extensions)
        raise ResourceValidationError(f"暂不支持该{kind_label}格式（{suffix or '无后缀'}），仅支持 {allowed}。")
    if not path.is_file():
        raise ResourceValidationError(
            f"硬盘上未找到该{kind_label}文件（{path.name}），请确认路径是否正确，或先把文件放回原位置。"
        )
    try:
        return path.resolve()
    except OSError:  # pragma: no cover - 极端路径解析失败时退回原路径
        return path


def _ensure_subtitle_file(raw_path: Any) -> Path:
    """校验手动指定的外挂字幕存在且为 `.srt` / `.vtt`。"""
    text = _clean(raw_path)
    if not text:
        raise ResourceValidationError("字幕路径不能为空。")
    try:
        path = Path(text).expanduser()
    except (OSError, ValueError) as exc:
        raise ResourceValidationError("字幕路径格式不正确，请重新选择文件。") from exc
    suffix = path.suffix.lower()
    if suffix not in SUBTITLE_EXTENSIONS:
        raise ResourceValidationError("字幕文件仅支持 .srt 或 .vtt 格式。")
    if not path.is_file():
        raise ResourceValidationError(f"未找到该字幕文件（{path.name}），请确认路径是否正确。")
    try:
        return path.resolve()
    except OSError:  # pragma: no cover
        return path


_EXPLICIT_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_LOCAL_HOST_RE = re.compile(r"^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:/|$)", re.IGNORECASE)


def _ensure_web_url(raw_url: Any) -> str:
    """校验并规范化网页资料地址：无协议裸域名自动补全 `https://`（本地地址补 `http://`），严格拦截危险协议。"""
    text = _clean(raw_url)
    if not text:
        raise ResourceValidationError("请填写网页地址。")
    if any(ch.isspace() for ch in text):
        raise ResourceValidationError("网页地址不能包含空格，请检查后重试。")

    lowered = text.lower()
    if lowered.startswith(("http://", "https://")):
        candidate = text
    elif _LOCAL_HOST_RE.match(text):
        candidate = f"http://{text}"
    elif _EXPLICIT_SCHEME_RE.match(text):
        # 显式携带其他协议（如 javascript: / file: / ftp: / data: / vbscript:）一律拦截
        raise ResourceValidationError("只支持 http:// 或 https:// 开头的合法网页地址，已拦截本地文件与脚本协议。")
    else:
        candidate = f"https://{text}"

    parsed = urlparse(candidate)
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc or not host:
        raise ResourceValidationError("只支持 http:// 或 https:// 开头的合法网页地址，已拦截本地文件与脚本协议。")
    if "." not in host and host != "localhost":
        raise ResourceValidationError("请输入有效的网站域名，例如 bilibili.com 或 https://www.fenbi.com。")
    return candidate[:1000]


def discover_subtitle(video_path: Path) -> str:
    """在同一目录按 `.vtt` → `.srt` → `.zh.vtt` → `.zh.srt` 顺序探测同名外挂字幕。"""
    for suffix in SUBTITLE_PROBE_ORDER:
        candidate = video_path.with_name(f"{video_path.stem}{suffix}")
        try:
            if candidate.is_file():
                return str(candidate)
        except OSError:  # pragma: no cover - 目录不可读时直接跳过
            continue
    return ""


def guess_title(resource_type: str, source_path: str) -> str:
    """标题为空时自动推导：本地文件取去后缀文件名，网页取域名（域名缺失退回完整地址）。"""
    if resource_type == "web":
        try:
            host = urlparse(source_path).hostname or ""
        except ValueError:  # pragma: no cover - urlparse 极少抛错
            host = ""
        return (host or source_path)[:120]
    try:
        return Path(source_path).stem[:120]
    except (OSError, ValueError):  # pragma: no cover
        return source_path[:120]


def pdf_total_pages(path: Path) -> int:
    """用 `pypdf` 读取 PDF 总页数；加密/损坏时安全回退 0，绝不阻断资料登记。"""
    if PdfReader is None:
        return 0
    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            try:
                reader.decrypt("")
            except Exception:  # noqa: BLE001 - 加密且无空密码，视为不可读
                return 0
        return len(reader.pages)
    except Exception:  # noqa: BLE001 - 任何解析异常都只回退 0 页
        return 0


# --------------------------------------------------------------------------------------
# 四、字幕读取、SRT → WebVTT 转换与结构化解析
# --------------------------------------------------------------------------------------

def read_text_tolerant(path: Path) -> str:
    """按 UTF-8-SIG → UTF-8 → GBK 顺序容错读取文本，最终以替换模式兜底。"""
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "utf-8", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def srt_to_vtt(text: str) -> str:
    """把 `.srt` 文本在内存中转为标准 `WEBVTT`：逗号时间戳换小数点、去序号行、补头部。"""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    lines = normalized.split("\n")
    output: list[str] = []
    for index, line in enumerate(lines):
        if "-->" in line:
            output.append(_TIME_LINE_RE.sub(r"\1.\2", line))
            continue
        stripped = line.strip()
        # SRT 的纯数字序号行（紧邻时间轴上一行）在 WebVTT 中不需要
        if stripped.isdigit():
            nxt = lines[index + 1].strip() if index + 1 < len(lines) else ""
            if "-->" in nxt:
                continue
        output.append(line)
    body = "\n".join(output).strip("\n")
    return f"WEBVTT\n\n{body}\n" if body else "WEBVTT\n\n"


def _parse_timestamp(token: str) -> float | None:
    """把 `HH:MM:SS,mmm` / `MM:SS.mmm` 解析为秒数，格式不认识返回 None。"""
    parts = token.strip().replace(",", ".").split(":")
    try:
        if len(parts) == 3:
            hours, mins, secs = parts
        elif len(parts) == 2:
            hours, mins, secs = "0", parts[0], parts[1]
        else:
            return None
        return int(hours) * 3600 + int(mins) * 60 + float(secs)
    except (TypeError, ValueError):
        return None


def parse_subtitle(path: Path | None) -> list[dict[str, Any]]:
    """把 `.srt` / `.vtt` 解析为 `[{start, end, text}]`；文件缺失或格式脏乱时返回空列表。"""
    if path is None:
        return []
    try:
        if not path.is_file():
            return []
        raw = read_text_tolerant(path)
    except OSError:
        return []

    normalized = raw.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    cues: list[dict[str, Any]] = []
    for block in re.split(r"\n\s*\n", normalized):
        lines = block.split("\n")
        ts_index = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if ts_index is None:
            continue  # WEBVTT 头部、NOTE / STYLE 块等无时间轴的内容直接跳过
        left, _, right = lines[ts_index].partition("-->")
        left_match = _TS_TOKEN_RE.search(left)
        right_match = _TS_TOKEN_RE.search(right)
        if left_match is None or right_match is None:
            continue
        start = _parse_timestamp(left_match.group(0))
        end = _parse_timestamp(right_match.group(0))
        if start is None or end is None or end < start:
            continue
        body = " ".join(line.strip() for line in lines[ts_index + 1 :] if line.strip())
        body = _INLINE_TAG_RE.sub("", body).strip()
        if not body:
            continue
        cues.append({"start": round(start, 3), "end": round(end, 3), "text": body})
    return cues


# --------------------------------------------------------------------------------------
# 五、0 Token 上下文抽取（视频字幕时间窗 / PDF 逐页文本）
# --------------------------------------------------------------------------------------

def _video_context(resource: dict[str, Any], at: float, window: float | None) -> dict[str, Any]:
    """按时间窗抽取与 `[max(0, at - window), at + window]` 相交的字幕（最多 60 条）。"""
    span = _clamp(window if window is not None else VIDEO_WINDOW_DEFAULT, VIDEO_WINDOW_MIN, VIDEO_WINDOW_MAX)
    low = max(0.0, at - span)
    high = at + span
    result: dict[str, Any] = {
        "resource_id": resource["id"],
        "resource_type": "video",
        "at": at,
        "has_text": False,
        "is_scanned_hint": False,
        "source_label": "",
        "page": None,
        "total_pages": None,
        "text": "",
        "segments": [],
    }

    subtitle_raw = _clean(resource.get("subtitle_path"))
    cues = parse_subtitle(Path(subtitle_raw)) if subtitle_raw else []
    if not cues:
        result["source_label"] = "该视频还没有可用的外挂字幕，可先观看画面，或补充 .srt / .vtt 字幕后重试。"
        return result

    selected = [cue for cue in cues if cue["end"] >= low and cue["start"] <= high][:CONTEXT_MAX_SEGMENTS]
    if not selected:
        result["source_label"] = f"字幕 {format_time_label(low)} ~ {format_time_label(high)} 区间内暂无台词。"
        return result

    segments = [
        {
            "start": cue["start"],
            "end": cue["end"],
            "label": format_time_label(cue["start"]),
            "text": cue["text"],
        }
        for cue in selected
    ]
    result.update(
        {
            "has_text": True,
            "source_label": f"外挂字幕 {format_time_label(low)} ~ {format_time_label(high)}（共 {len(segments)} 句）",
            "text": _truncate_text("\n".join(item["text"] for item in segments)),
            "segments": segments,
        }
    )
    return result


def _extract_page_text(reader: Any, page_no: int) -> str:
    """抽取单页文本；单页损坏时只让该页为空，不影响整份文档。"""
    try:
        return (reader.pages[page_no - 1].extract_text() or "").strip()
    except Exception:  # noqa: BLE001 - 单页解析异常按空页处理
        return ""


def _pdf_context(resource: dict[str, Any], at: float, window: float | None) -> dict[str, Any]:
    """抽取 PDF 当前页与前后邻页文本；扫描页 / 加密损坏文件全部优雅降级。"""
    result: dict[str, Any] = {
        "resource_id": resource["id"],
        "resource_type": "pdf",
        "at": at,
        "has_text": False,
        "is_scanned_hint": True,
        "source_label": "",
        "page": None,
        "total_pages": None,
        "text": "",
        "segments": [],
    }

    path = Path(_clean(resource.get("source_path")))
    try:
        file_ready = path.is_file()
    except OSError:  # pragma: no cover
        file_ready = False
    if not file_ready:
        result["source_label"] = (
            "硬盘上的 PDF 原文件未找到（可能已被移动或重命名），请在资料库中重新定位路径。"
        )
        return result
    if PdfReader is None:  # pragma: no cover - 依赖缺失兜底
        result["source_label"] = "当前运行环境缺少 PDF 解析组件，暂时无法抽取正文。"
        return result

    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            reader.decrypt("")
        total_pages = len(reader.pages)
    except Exception:  # noqa: BLE001 - 加密 / 损坏统一降级，绝不抛 500
        result["source_label"] = "该 PDF 无法读取（可能已加密或文件损坏），建议重新定位文件或换阅读器打开。"
        return result

    if total_pages <= 0:
        result["source_label"] = "该 PDF 没有任何页面，暂时无法抽取正文。"
        return result

    try:
        requested = int(at) if at else 1
    except (TypeError, ValueError):
        requested = 1
    page_no = min(max(requested, 1), total_pages)
    span = int(_clamp(window if window is not None else PDF_WINDOW_DEFAULT, 0, PDF_WINDOW_MAX))

    current_text = _extract_page_text(reader, page_no)
    is_scanned = len(re.sub(r"\s+", "", current_text)) < PDF_SCANNED_MIN_CHARS

    chunks: list[str] = []
    if current_text:
        chunks.append(current_text)
    for offset in range(1, span + 1):
        for neighbor in (page_no - offset, page_no + offset):
            if 1 <= neighbor <= total_pages:
                neighbor_text = _extract_page_text(reader, neighbor)
                if neighbor_text:
                    chunks.append(f"[第 {neighbor} 页] {neighbor_text}")

    text = _truncate_text("\n".join(chunks))
    label = f"PDF 第 {page_no} 页 / 共 {total_pages} 页"
    if is_scanned:
        label += "（本页几乎没有可提取文字，疑似扫描版或纯公式，建议开启看图 / 框选放大）"
    result.update(
        {
            "has_text": bool(re.sub(r"\s+", "", text)),
            "is_scanned_hint": is_scanned,
            "source_label": label,
            "page": page_no,
            "total_pages": total_pages,
            "text": text,
        }
    )
    return result


def build_context(resource: dict[str, Any], at: float = 0.0, window: float | None = None) -> dict[str, Any]:
    """按资料类型分发 0 Token 上下文抽取；网页资料返回安全空结果（绝不报错）。"""
    safe_at = max(float(at or 0.0), 0.0)
    resource_type = resource.get("resource_type")
    if resource_type == "video":
        return _video_context(resource, safe_at, window)
    if resource_type == "pdf":
        return _pdf_context(resource, safe_at, window)
    return {
        "resource_id": resource["id"],
        "resource_type": resource_type if resource_type in db_manager.RESOURCE_TYPES else "web",
        "at": safe_at,
        "has_text": False,
        "is_scanned_hint": False,
        "source_label": "网页资料暂不支持离线正文抽取，请在浏览器净化阅读原文。",
        "page": None,
        "total_pages": None,
        "text": "",
        "segments": [],
    }


# --------------------------------------------------------------------------------------
# 六、资料业务编排（登记 / 去重 / 局部更新 / 断点保存 / 删除）
# --------------------------------------------------------------------------------------

def list_resources(resource_type: str | None = None, goal_id: int | None = None) -> list[dict[str, Any]]:
    """按类型与目标筛选资料列表（排序与聚合字段由数据底座统一保证）。"""
    return db_manager.list_resources(resource_type=resource_type, goal_id=goal_id)


def get_resource(resource_id: int) -> dict[str, Any]:
    """读取单个资料，不存在抛 `ResourceNotFoundError`。"""
    resource = db_manager.get_resource(resource_id)
    if resource is None:
        raise ResourceNotFoundError("该学习资料不存在，可能已被删除。")
    return resource


def _require_goal(goal_id: Any) -> int:
    """校验学习目标存在并返回 id（不存在抛 404 中文提示）。"""
    gid = int(goal_id)
    if db_manager.get_goal(gid) is None:
        raise ResourceNotFoundError("所选学习目标不存在，可能已被删除，请刷新后重新选择。")
    return gid


def create_resource(payload: dict[str, Any]) -> dict[str, Any]:
    """登记学习资料：白名单校验 + 去重友好（同路径刷新最近打开时间并同步新字段）。"""
    resource_type = _clean(payload.get("resource_type"))
    if resource_type not in db_manager.RESOURCE_TYPES:
        raise ResourceValidationError("资料类型只能是视频（video）、PDF（pdf）或网页（web）。")

    goal_id = payload.get("goal_id")
    if goal_id is not None:
        goal_id = _require_goal(goal_id)

    raw_title = _clean(payload.get("title"))[:120]
    raw_subtitle = _clean(payload.get("subtitle_path"))
    purify_css = str(payload.get("purify_css") or "")
    subtitle_path = ""
    progress_value = 0.0
    total_value = 0.0

    if resource_type == "video":
        source_path = str(_ensure_local_file(payload.get("source_path"), VIDEO_EXTENSIONS, "视频"))
        if raw_subtitle:
            subtitle_path = str(_ensure_subtitle_file(raw_subtitle))
        else:
            subtitle_path = discover_subtitle(Path(source_path))
    elif resource_type == "pdf":
        source_path = str(_ensure_local_file(payload.get("source_path"), (".pdf",), "PDF"))
        total_value = float(pdf_total_pages(Path(source_path)))
        progress_value = 1.0
    else:
        source_path = _ensure_web_url(payload.get("source_path"))

    existing = db_manager.find_resource_by_source(resource_type, source_path)
    if existing is not None:
        changes: dict[str, Any] = {"last_opened_at": _now_str()}
        if raw_title:
            changes["title"] = raw_title
        if goal_id is not None:
            changes["goal_id"] = goal_id
        if raw_subtitle and resource_type == "video":
            changes["subtitle_path"] = subtitle_path
        if _clean(purify_css):
            changes["purify_css"] = purify_css
        updated = db_manager.update_resource(existing["id"], changes)
        return updated or existing

    title = raw_title or guess_title(resource_type, source_path)
    new_id = db_manager.create_resource(
        resource_type=resource_type,
        title=title,
        source_path=source_path,
        goal_id=goal_id,
        subtitle_path=subtitle_path,
        progress_value=progress_value,
        total_value=total_value,
        purify_css=purify_css,
    )
    created = db_manager.get_resource(new_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ResourceValidationError("学习资料登记失败，请稍后重试。")
    return created


def update_resource(resource_id: int, payload: dict[str, Any]) -> dict[str, Any]:
    """局部更新资料（`exclude_unset` 语义）；`goal_id=None` 解绑目标，`subtitle_path=""` 清除字幕。"""
    current = get_resource(resource_id)
    resource_type = current["resource_type"]
    fields: dict[str, Any] = {}

    if "title" in payload and payload["title"] is not None:
        title = _clean(payload["title"])
        if not title:
            raise ResourceValidationError("资料名称不能为空。")
        fields["title"] = title[:120]

    if "goal_id" in payload:
        gid = payload["goal_id"]
        fields["goal_id"] = None if gid is None else _require_goal(gid)

    if "source_path" in payload and payload["source_path"] is not None:
        if resource_type == "video":
            fields["source_path"] = str(_ensure_local_file(payload["source_path"], VIDEO_EXTENSIONS, "视频"))
        elif resource_type == "pdf":
            fields["source_path"] = str(_ensure_local_file(payload["source_path"], (".pdf",), "PDF"))
        else:
            fields["source_path"] = _ensure_web_url(payload["source_path"])

    if "subtitle_path" in payload and payload["subtitle_path"] is not None:
        raw_subtitle = _clean(payload["subtitle_path"])
        if not raw_subtitle:
            fields["subtitle_path"] = ""
        elif resource_type != "video":
            raise ResourceValidationError("只有视频资料才能挂载外挂字幕。")
        else:
            fields["subtitle_path"] = str(_ensure_subtitle_file(raw_subtitle))

    if "purify_css" in payload and payload["purify_css"] is not None:
        fields["purify_css"] = str(payload["purify_css"])[:4000]

    if "progress_value" in payload and payload["progress_value"] is not None:
        fields["progress_value"] = max(float(payload["progress_value"]), 0.0)

    if "total_value" in payload and payload["total_value"] is not None:
        fields["total_value"] = max(float(payload["total_value"]), 0.0)

    if payload.get("touch_opened"):
        fields["last_opened_at"] = _now_str()

    updated = db_manager.update_resource(resource_id, fields)
    if updated is None:
        raise ResourceNotFoundError("该学习资料不存在，可能已被删除。")
    return updated


def save_progress(resource_id: int, progress_value: float, total_value: float | None = None) -> dict[str, Any]:
    """高频轻量断点保存：只写进度、总时长/总页数与最近打开时间。"""
    fields: dict[str, Any] = {
        "progress_value": max(float(progress_value or 0.0), 0.0),
        "last_opened_at": _now_str(),
    }
    if total_value is not None:
        fields["total_value"] = max(float(total_value), 0.0)
    updated = db_manager.update_resource(resource_id, fields)
    if updated is None:
        raise ResourceNotFoundError("该学习资料不存在，可能已被删除。")
    return updated


def managed_transcripts_dir() -> Path:
    """本软件托管的离线转写字幕目录 `get_data_dir() / "transcripts"`（红线 T-05）。"""
    return db_manager.get_data_dir() / TRANSCRIPTS_DIR_NAME


def is_managed_subtitle(raw_path: Any) -> bool:
    """严格判定字幕是否位于托管 `transcripts/` 目录内（`resolve().is_relative_to()`）。"""
    text = _clean(raw_path)
    if not text:
        return False
    try:
        target = Path(text).expanduser().resolve()
        base = managed_transcripts_dir().resolve()
    except (OSError, ValueError):
        return False
    return target.is_relative_to(base)


def _cleanup_managed_subtitle(raw_path: Any) -> None:
    """仅删除托管目录内的转写 `.srt`；用户自有目录字幕与原视频一律不碰。"""
    if not is_managed_subtitle(raw_path):
        return
    try:
        Path(_clean(raw_path)).expanduser().unlink(missing_ok=True)
    except OSError:  # pragma: no cover - 文件被占用时静默跳过
        pass


def delete_resource(resource_id: int) -> None:
    """删除资料书签与名下笔记，并联动清理全篇总结缓存与配套讲义绑定（**绝不删除磁盘原文件**）。

    额外：仅当该资料的 `subtitle_path` 落在本软件托管目录 `get_data_dir() / "transcripts"` 内时，
    才联动删除托管 `.srt`（严格 `resolve().is_relative_to()` 判定，**绝不触碰用户原视频与自有字幕**）。
    """
    resource = db_manager.get_resource(resource_id)
    if resource is None:
        raise ResourceNotFoundError("该学习资料不存在，可能已被删除。")
    managed_subtitle = _clean(resource.get("subtitle_path"))

    if not db_manager.delete_resource(resource_id):
        raise ResourceNotFoundError("该学习资料不存在，可能已被删除。")
    _cleanup_managed_subtitle(managed_subtitle)
    # 清理该资料对应的全篇总结缓存
    db_manager.set_setting(_summary_setting_key(resource_id), "")
    # 清理配套讲义映射中以该资料作为视频 key 或讲义 value 的孤儿关联
    bindings = _load_handout_bindings()
    target_key = str(int(resource_id))
    target_val = int(resource_id)
    cleaned = {k: v for k, v in bindings.items() if k != target_key and v != target_val}
    if len(cleaned) != len(bindings):
        _save_handout_bindings(cleaned)


# --------------------------------------------------------------------------------------
# 七、流式播放与字幕（安全铁律：只认数据库登记的路径）
# --------------------------------------------------------------------------------------

def resolve_stream_target(resource_id: int) -> tuple[Path, str]:
    """返回本地流媒体文件的绝对路径与显式 MIME；网页资料 400，文件缺失 404。"""
    resource = get_resource(resource_id)
    if resource["resource_type"] == "web":
        raise ResourceValidationError("网页资料没有本地文件可播放，请直接在浏览器中打开原网页。")
    path = Path(_clean(resource.get("source_path")))
    try:
        exists = path.is_file()
    except OSError:  # pragma: no cover
        exists = False
    if not exists:
        raise ResourceNotFoundError("硬盘上的原文件未找到（可能已被移动或重命名），请在资料库中重新定位路径。")
    return path, media_type_for(path)


def build_subtitle_vtt(resource_id: int) -> str:
    """读取外挂字幕并统一返回标准 WebVTT 文本（`.srt` 在内存中实时转换）。"""
    resource = get_resource(resource_id)
    if resource["resource_type"] != "video":
        raise ResourceNotFoundError("只有视频资料才有外挂字幕。")
    raw_subtitle = _clean(resource.get("subtitle_path"))
    if not raw_subtitle:
        raise ResourceNotFoundError("该视频还没有挂载外挂字幕，可补充同名字幕文件后重试。")
    path = Path(raw_subtitle)
    try:
        exists = path.is_file()
    except OSError:  # pragma: no cover
        exists = False
    if not exists:
        raise ResourceNotFoundError("字幕文件未找到（可能已被移动或重命名），请在资料库中重新指定。")

    text = read_text_tolerant(path)
    if path.suffix.lower() == ".srt":
        return srt_to_vtt(text)
    stripped = text.lstrip("\ufeff").lstrip()
    if stripped.upper().startswith("WEBVTT"):
        return text
    return srt_to_vtt(text)


# --------------------------------------------------------------------------------------
# 八、时间戳 / 页码笔记业务编排
# --------------------------------------------------------------------------------------

def _default_anchor_type(resource_type: str) -> str:
    """按资料类型推导默认锚点类型：视频 → time，PDF → page，网页 → web。"""
    if resource_type == "video":
        return "time"
    if resource_type == "pdf":
        return "page"
    if resource_type == "web":
        return "web"
    return "general"


def list_notes(resource_id: int) -> list[dict[str, Any]]:
    """返回某资料的全部笔记（按锚点升序）；资料不存在抛 404。"""
    get_resource(resource_id)
    return db_manager.list_resource_notes(resource_id)


def create_note(resource_id: int, payload: dict[str, Any]) -> dict[str, Any]:
    """新建笔记：锚点类型自动推导、标签为空时自动格式化、目标归属自动继承资料。"""
    resource = get_resource(resource_id)
    anchor_type = _clean(payload.get("anchor_type")) or _default_anchor_type(resource["resource_type"])
    if anchor_type not in db_manager.NOTE_ANCHOR_TYPES:
        anchor_type = "general"
    try:
        anchor_value = max(float(payload.get("anchor_value") or 0.0), 0.0)
    except (TypeError, ValueError):
        anchor_value = 0.0
    content = _clean(payload.get("content"))
    if not content:
        raise ResourceValidationError("笔记正文不能为空。")
    label = _clean(payload.get("anchor_label")) or format_anchor_label(anchor_type, anchor_value)

    note_id = db_manager.create_resource_note(
        resource_id=resource["id"],
        content=content[:3000],
        anchor_type=anchor_type,
        anchor_value=anchor_value,
        anchor_label=label[:60],
        quote_text=_clean(payload.get("quote_text"))[:1000],
        goal_id=resource.get("goal_id"),
    )
    note = db_manager.get_resource_note(note_id)
    if note is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ResourceValidationError("笔记保存失败，请稍后重试。")
    return note


def update_note(note_id: int, payload: dict[str, Any]) -> dict[str, Any]:
    """局部更新笔记；锚点数值变动且未显式给标签时，自动重新格式化标签。"""
    current = db_manager.get_resource_note(note_id)
    if current is None:
        raise ResourceNotFoundError("该笔记不存在，可能已被删除。")

    fields: dict[str, Any] = {}
    if "content" in payload and payload["content"] is not None:
        content = _clean(payload["content"])
        if not content:
            raise ResourceValidationError("笔记正文不能为空。")
        fields["content"] = content[:3000]
    if "quote_text" in payload and payload["quote_text"] is not None:
        fields["quote_text"] = _clean(payload["quote_text"])[:1000]
    if "anchor_value" in payload and payload["anchor_value"] is not None:
        fields["anchor_value"] = max(float(payload["anchor_value"]), 0.0)
    if "anchor_label" in payload and payload["anchor_label"] is not None:
        label = _clean(payload["anchor_label"])
        anchor_value = fields.get("anchor_value", current["anchor_value"])
        fields["anchor_label"] = (label or format_anchor_label(current["anchor_type"], anchor_value))[:60]
    elif "anchor_value" in fields:
        fields["anchor_label"] = format_anchor_label(current["anchor_type"], fields["anchor_value"])

    updated = db_manager.update_resource_note(note_id, fields)
    if updated is None:
        raise ResourceNotFoundError("该笔记不存在，可能已被删除。")
    return updated


def delete_note(note_id: int) -> None:
    """删除单条笔记；不存在抛 404。"""
    if not db_manager.delete_resource_note(note_id):
        raise ResourceNotFoundError("该笔记不存在，可能已被删除。")


# --------------------------------------------------------------------------------------
# 九、Phase 3 · T3.1c 配套讲义绑定、全篇总结缓存与区间 0 Token 文本抽取（0 L3 改表）
# --------------------------------------------------------------------------------------

def _summary_setting_key(resource_id: int) -> str:
    """返回单条资料全篇总结缓存在 `app_settings` 中的键名。"""
    return f"{SUMMARY_SETTING_PREFIX}{int(resource_id)}"


def _load_handout_bindings() -> dict[str, int]:
    """读取 `cabin.handout_bindings` 映射（`{"<video_id>": <pdf_id>}`）；损坏时安全回退空字典。"""
    raw = db_manager.get_setting(HANDOUT_BINDINGS_SETTING_KEY, "")
    if not raw or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    result: dict[str, int] = {}
    for key, value in parsed.items():
        try:
            vid = int(str(key).strip())
            pid = int(value)
        except (TypeError, ValueError):
            continue
        if vid > 0 and pid > 0:
            result[str(vid)] = pid
    return result


def _save_handout_bindings(bindings: dict[str, int]) -> None:
    """持久化 `cabin.handout_bindings` JSON 映射；为空时写入空串。"""
    if not bindings:
        db_manager.set_setting(HANDOUT_BINDINGS_SETTING_KEY, "")
        return
    db_manager.set_setting(
        HANDOUT_BINDINGS_SETTING_KEY,
        json.dumps(bindings, ensure_ascii=False),
    )


def get_handout(video_resource_id: int) -> dict[str, Any]:
    """查询视频绑定的配套 PDF 讲义；视频不存在抛 404，绑定的 PDF 若已删除则静默返回空。"""
    get_resource(video_resource_id)
    bindings = _load_handout_bindings()
    mapped_id = bindings.get(str(int(video_resource_id)))
    if mapped_id is None:
        return {"resource_id": int(video_resource_id), "handout_id": None, "handout": None}

    handout = db_manager.get_resource(mapped_id)
    if handout is None or handout.get("resource_type") != "pdf":
        return {"resource_id": int(video_resource_id), "handout_id": None, "handout": None}

    return {
        "resource_id": int(video_resource_id),
        "handout_id": int(handout["id"]),
        "handout": handout,
    }


def bind_handout(video_resource_id: int, handout_id: int | None) -> dict[str, Any]:
    """为视频课程绑定或解绑配套 PDF 讲义；严格校验主资料为 video、目标为存在的 pdf。"""
    resource = get_resource(video_resource_id)
    if resource["resource_type"] != "video":
        raise ResourceValidationError("只有视频课程才支持绑定配套 PDF 讲义。")

    bindings = _load_handout_bindings()
    key = str(int(video_resource_id))

    if handout_id is None:
        if key in bindings:
            bindings.pop(key, None)
            _save_handout_bindings(bindings)
        return {"resource_id": int(video_resource_id), "handout_id": None, "handout": None}

    target_id = int(handout_id)
    if target_id == int(video_resource_id):
        raise ResourceValidationError("不能把视频自身设为配套讲义。")

    handout = db_manager.get_resource(target_id)
    if handout is None:
        raise ResourceNotFoundError("所选配套 PDF 讲义不存在，可能已被删除。")
    if handout.get("resource_type") != "pdf":
        raise ResourceValidationError("配套讲义必须是 PDF 文档。")

    bindings[key] = target_id
    _save_handout_bindings(bindings)
    return {
        "resource_id": int(video_resource_id),
        "handout_id": target_id,
        "handout": handout,
    }


def get_summary_cache(resource_id: int) -> dict[str, Any] | None:
    """读取单条资料的全篇总结本地缓存；资料不存在抛 404，尚未生成返回 None。"""
    get_resource(resource_id)
    raw = db_manager.get_setting(_summary_setting_key(resource_id), "")
    if not raw or not raw.strip():
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    summary_markdown = str(parsed.get("summary_markdown") or "").strip()
    if not summary_markdown:
        return None
    return {
        "resource_id": int(resource_id),
        "summary_markdown": summary_markdown,
        "span_label": str(parsed.get("span_label") or ""),
        "mode_label": str(parsed.get("mode_label") or ""),
        "context_used": str(parsed.get("context_used") or ""),
        "total_tokens": max(int(parsed.get("total_tokens") or 0), 0),
        "latency_ms": max(int(parsed.get("latency_ms") or 0), 0),
        "updated_at": str(parsed.get("updated_at") or ""),
    }


def save_summary_cache(
    *,
    resource_id: int,
    summary_markdown: str,
    span_label: str = "",
    mode_label: str = "",
    context_used: str = "",
    total_tokens: int = 0,
    latency_ms: int = 0,
    updated_at: str | None = None,
) -> dict[str, Any]:
    """将全篇课程总结持久化写入 `app_settings`（键：`cabin.summary.<resource_id>`）。"""
    payload: dict[str, Any] = {
        "resource_id": int(resource_id),
        "summary_markdown": str(summary_markdown or "").strip(),
        "span_label": str(span_label or "").strip()[:80],
        "mode_label": str(mode_label or "").strip()[:80],
        "context_used": str(context_used or "").strip()[:240],
        "total_tokens": max(int(total_tokens or 0), 0),
        "latency_ms": max(int(latency_ms or 0), 0),
        "updated_at": updated_at or _now_str(),
    }
    db_manager.set_setting(
        _summary_setting_key(resource_id),
        json.dumps(payload, ensure_ascii=False),
    )
    return payload


def delete_summary_cache(resource_id: int) -> None:
    """清空单条资料的全篇总结本地缓存；资料不存在抛 404。"""
    get_resource(resource_id)
    db_manager.set_setting(_summary_setting_key(resource_id), "")


def _even_sample(items: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    """按索引等间隔均匀采样，确保**首条与末条必被选中**且保持时间递增（绝不截丢后半节课）。"""
    total = len(items)
    if limit <= 0 or total == 0:
        return []
    if total <= limit:
        return list(items)
    if limit == 1:
        return [items[0]]
    step = (total - 1) / (limit - 1)
    picked: list[int] = []
    for index in range(limit):
        pos = int(round(index * step))
        pos = min(max(pos, 0), total - 1)
        if not picked or pos > picked[-1]:
            picked.append(pos)
    return [items[pos] for pos in picked]


def _fit_sampled_lines(lines: list[str], max_chars: int) -> str:
    """把采样后的台词行压进字符预算：先按行等比截断，再兜底整体截断（保证首尾不丢）。"""
    text = "\n".join(lines)
    if len(text) <= max_chars:
        return text
    per_line = max(8, max_chars // max(len(lines), 1) - 2)
    trimmed = [line if len(line) <= per_line else line[: per_line - 1].rstrip() + "…" for line in lines]
    return _truncate_text("\n".join(trimmed), max_chars)


def extract_subtitle_range(
    resource: dict[str, Any],
    start_sec: float | None = None,
    end_sec: float | None = None,
    *,
    max_chars: int = 1200,
    max_segments: int = 120,
) -> dict[str, Any]:
    """按任意 `[start_sec, end_sec]` 区间抽取带 `[MM:SS]` 标签的外挂字幕文本（0 Token）。

    当区间内台词条数超过 `max_segments` 或拼接后超过 `max_chars` 时，**按时间跨度等间隔均匀采样**：
    课程开头、中段、结尾全程覆盖且严格按时间递增，绝不粗暴截断丢掉后半节课。
    """
    subtitle_raw = _clean(resource.get("subtitle_path"))
    cues = parse_subtitle(Path(subtitle_raw)) if subtitle_raw else []
    if not cues:
        return {
            "has_text": False,
            "text": "",
            "segment_count": 0,
            "source_label": "无外挂字幕",
        }

    low = max(0.0, float(start_sec)) if start_sec is not None else 0.0
    high = max(low, float(end_sec)) if end_sec is not None else None

    if high is None:
        in_range = [cue for cue in cues if cue["end"] >= low]
    else:
        in_range = [cue for cue in cues if cue["end"] >= low and cue["start"] <= high]

    if not in_range:
        return {
            "has_text": False,
            "text": "",
            "segment_count": 0,
            "source_label": "选定区间内无台词",
        }

    limit = max(int(max_segments), 1)

    def _render(items: list[dict[str, Any]]) -> list[str]:
        return [f"[{format_time_label(cue['start'])}] {cue['text']}" for cue in items]

    preview = _render(in_range)
    avg_line_chars = max(sum(len(line) for line in preview) / max(len(preview), 1), 12.0)
    # 先按字符预算估算可容纳条数（至少 3 条，保障开头 / 中段 / 结尾全覆盖），再做等间隔采样
    target = min(limit, len(in_range), max(int(max_chars // (avg_line_chars + 1)), 3))
    selected = _even_sample(in_range, target)
    lines = _render(selected)
    # 估算偏差导致仍超预算时继续对半降采样（下限 3 条），最后按行等比截断
    while len(selected) > 3 and len("\n".join(lines)) > max_chars:
        selected = _even_sample(in_range, max(len(selected) // 2, 3))
        lines = _render(selected)
    text = _fit_sampled_lines(lines, max_chars)

    range_label = (
        f"{format_time_label(low)} ~ {format_time_label(high)}"
        if high is not None
        else f"{format_time_label(selected[0]['start'])} ~ {format_time_label(selected[-1]['end'])}"
    )
    sampled_note = f"，按时间均匀采样 {len(selected)} 句" if len(selected) < len(in_range) else ""
    return {
        "has_text": bool(text.strip()),
        "text": text,
        "segment_count": len(selected),
        "source_label": f"外挂字幕 {range_label}（共 {len(in_range)} 句{sampled_note}）",
    }


def extract_pdf_pages_text(
    resource: dict[str, Any],
    start_page: int = 1,
    end_page: int = PDF_RANGE_MAX_PAGES,
) -> dict[str, Any]:
    """0 Token 抽取 PDF `[start_page, end_page]` 文本（最多 30 页、总字数 ≤ 6000 字），安全降级不抛 500。"""
    if resource.get("resource_type") != "pdf":
        raise ResourceValidationError("只有 PDF 文档才支持按页码区间抽取文本。")

    req_start = max(int(start_page or 1), 1)
    req_end = max(int(end_page or req_start), req_start)
    result: dict[str, Any] = {
        "resource_id": int(resource["id"]),
        "start_page": req_start,
        "end_page": req_end,
        "total_pages": 0,
        "extracted_pages": 0,
        "scanned_pages": [],
        "has_text": False,
        "source_label": "",
        "text": "",
    }

    path = Path(_clean(resource.get("source_path")))
    try:
        file_ready = path.is_file()
    except OSError:  # pragma: no cover
        file_ready = False
    if not file_ready:
        result["source_label"] = (
            "硬盘上的 PDF 原文件未找到（可能已被移动或重命名），请在资料库中重新定位路径。"
        )
        return result
    if PdfReader is None:  # pragma: no cover
        result["source_label"] = "当前运行环境缺少 PDF 解析组件，暂时无法抽取正文。"
        return result

    try:
        reader = PdfReader(str(path))
        if reader.is_encrypted:
            reader.decrypt("")
        total_pages = len(reader.pages)
    except Exception:  # noqa: BLE001 - 加密/损坏优雅降级绝不抛 500
        result["source_label"] = "该 PDF 无法读取（可能已加密或文件损坏），建议解除加密或重新定位文件。"
        return result

    if total_pages <= 0:
        result["source_label"] = "该 PDF 没有任何页面，暂时无法抽取正文。"
        return result

    safe_start = min(req_start, total_pages)
    safe_end = min(max(req_end, safe_start), total_pages)
    if safe_end - safe_start + 1 > PDF_RANGE_MAX_PAGES:
        safe_end = safe_start + PDF_RANGE_MAX_PAGES - 1

    blocks: list[str] = []
    scanned_pages: list[int] = []
    for page_no in range(safe_start, safe_end + 1):
        page_text = _extract_page_text(reader, page_no)
        if len(re.sub(r"\s+", "", page_text)) < PDF_SCANNED_MIN_CHARS:
            scanned_pages.append(page_no)
        if page_text:
            blocks.append(f"[第 {page_no} 页]\n{page_text}")

    joined = _truncate_text("\n\n".join(blocks), PDF_RANGE_TEXT_LIMIT)
    extracted_pages = safe_end - safe_start + 1
    has_text = bool(re.sub(r"\s+", "", joined))
    label = f"PDF 第 {safe_start}~{safe_end} 页 / 共 {total_pages} 页"
    if scanned_pages:
        label += f"（含 {len(scanned_pages)} 页疑似扫描版）"

    result.update(
        {
            "start_page": safe_start,
            "end_page": safe_end,
            "total_pages": total_pages,
            "extracted_pages": extracted_pages,
            "scanned_pages": scanned_pages,
            "has_text": has_text,
            "source_label": label,
            "text": joined,
        }
    )
    return result


# --------------------------------------------------------------------------------------
# 十、Phase 3 · T3.2a 内置网页净化预设库与域名自定义覆盖（0 改 L3 表）
# --------------------------------------------------------------------------------------

# 内置 7 套精选净化预设（纯常量，0 外网请求，严格对齐契约 2.1 / 3.2 节）
PURIFY_PRESET_DEFS: tuple[dict[str, str], ...] = (
    {
        "domain": "bilibili.com",
        "name": "B站 · 专注看课模式",
        "description": "隐藏右侧推荐视频、底部评论区与无关推广条，仅保留播放器与分P选集",
        "css": (
            "/* B站 · 专注看课模式 */\n"
            ".bili-header, .mini-header, .bili-header__banner, .recommended-swipe,\n"
            ".bili-feed4, .palette-button-outer, .activity-materials, .ad-report,\n"
            ".right-container, .recommend-list-v1, .video-page-special-card-small,\n"
            "#comment, .comment-container, .bpx-player-sending-area, .bili-guide,\n"
            ".bili-dyn-home--member, .floor-single-card {\n"
            "  display: none !important;\n"
            "}\n"
            ".video-container-v1, #bilibili-player, .bpx-player-container {\n"
            "  width: 100% !important;\n"
            "  max-width: 100% !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "icourse163.org",
        "name": "中国大学 MOOC · 纯净慕课模式",
        "description": "隐藏顶部推广、悬浮二维码与推荐课程栏，只留课程视频与目录",
        "css": (
            "/* 中国大学 MOOC · 纯净慕课模式 */\n"
            ".m-header, .ux-mooc-header, .course-banner, .m-qrcode-layer,\n"
            ".ux-pop-qrcode, .ux-modal-qrcode, .download-app, .m-app-download,\n"
            ".course-recommend, .recommend-course, .m-recombox, #courseRec,\n"
            ".u-sidebar, .ux-ad, .f-recommend {\n"
            "  display: none !important;\n"
            "}\n"
            ".m-courseInfo, .course-video, .ux-video-wrap {\n"
            "  width: 100% !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "fenbi.com",
        "name": "粉笔 · 纯净听课刷题模式",
        "description": "隐藏浮动营销窗、客服气泡与促销条，专注听课与刷题",
        "css": (
            "/* 粉笔 · 纯净听课刷题模式 */\n"
            ".fb-service, .service-entry, .customer-service, .service-bubble,\n"
            ".float-ad, .side-ad, .marketing-modal, .promo-bar, .activity-bar,\n"
            ".ad-banner, .download-app-bar, .fb-download-guide {\n"
            "  display: none !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "youtube.com",
        "name": "YouTube · 纯净看课模式",
        "description": "隐藏右侧相关视频、底部评论区与顶部多余横幅，播放器自动占满主栏",
        "css": (
            "/* YouTube · 纯净看课模式 */\n"
            "#related, ytd-watch-next-secondary-results-renderer, #comments, ytd-comments,\n"
            "#masthead-ad, ytd-banner-promo-renderer, ytd-statement-banner-renderer,\n"
            "ytd-merch-shelf-renderer, ytd-display-ad-renderer, #chat-container {\n"
            "  display: none !important;\n"
            "}\n"
            "ytd-watch-flexy[flexy] #primary, ytd-watch-flexy[flexy] #primary-inner {\n"
            "  max-width: 100% !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "pan.quark.cn",
        "name": "夸克网盘 · 纯净看课模式",
        "description": "隐藏推广横幅、客户端下载浮层、会员促销弹窗与右侧无关栏，只留播放器",
        "css": (
            "/* 夸克网盘 · 纯净看课模式 */\n"
            ".quark-promo-banner, .quark-download-guide, .client-download-layer,\n"
            ".vip-promo, .vip-banner, .member-ad, .pay-popup, .upgrade-modal,\n"
            ".right-sidebar, .side-recommend, .guess-like, .float-advert,\n"
            ".drive-header-ad, .banner-ad, .activity-entry {\n"
            "  display: none !important;\n"
            "}\n"
            ".video-player-wrap, .player-container, .quark-player {\n"
            "  width: 100% !important;\n"
            "  max-width: 100% !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "sihaigongkao.com",
        "name": "四海公考 · 纯净听课模式",
        "description": "隐藏客服浮窗、营销推广横幅与无关侧栏，专注听课与做题",
        "css": (
            "/* 四海公考 · 纯净听课模式 */\n"
            ".kefu-float, .service-float, .customer-service, .kefu-entry,\n"
            ".promo-banner, .marketing-banner, .ad-banner, .activity-banner,\n"
            ".side-column, .sidebar-recommend, .course-recommend, .notice-float,\n"
            ".download-app-tip, .wechat-guide {\n"
            "  display: none !important;\n"
            "}\n"
            ".course-play, .video-container, .player-box {\n"
            "  width: 100% !important;\n"
            "  max-width: 100% !important;\n"
            "}\n"
        ),
    },
    {
        "domain": "generic",
        "name": "通用文档 / 博客 · 阅读净化模式",
        "description": "隐藏通用广告位、侧边推荐与底部登录引导遮罩，还原干净阅读版面",
        "css": (
            "/* 通用文档 / 博客 · 阅读净化模式 */\n"
            ".ad, .ads, .advert, .advertisement, .adsbygoogle,\n"
            "[class*=\"advert\"], [id*=\"advert\"],\n"
            ".sidebar, aside, .recommend, .related, .share-bar,\n"
            ".login-mask, .login-modal, .paywall-mask, .fixed-download,\n"
            ".float-bar, .back-to-top {\n"
            "  display: none !important;\n"
            "}\n"
            "body { overflow-x: hidden !important; }\n"
        ),
    },
)

PURIFY_BUILTIN_DOMAINS: tuple[str, ...] = tuple(item["domain"] for item in PURIFY_PRESET_DEFS)


def _normalize_purify_domain(raw_domain: Any) -> str:
    """规范化域名：小写、去 `www.`，严格校验 `^[a-z0-9.-]{1,120}$`（非法抛中文 400）。"""
    text = _clean(raw_domain).lower()
    if text.startswith("www."):
        text = text[4:]
    text = text.rstrip(".")
    if not text or not PURIFY_DOMAIN_RE.match(text):
        raise ResourceValidationError(
            "域名格式不正确，只需填写形如 bilibili.com 的纯域名（不含 http:// 、路径与空格）。"
        )
    return text


def _load_purify_rules() -> dict[str, str]:
    """读取 `cabin.purify_rules` 域名字典；损坏或空值时安全回退空字典。"""
    raw = db_manager.get_setting(PURIFY_RULES_SETTING_KEY, "")
    if not raw or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    if not isinstance(parsed, dict):
        return {}

    rules: dict[str, str] = {}
    for key, value in parsed.items():
        domain = str(key or "").strip().lower()
        css = str(value or "")
        if not domain or not css.strip():
            continue
        if len(rules) >= PURIFY_DOMAIN_MAX_RULES:
            break
        rules[domain] = css[:PURIFY_DOMAIN_CSS_MAX]
    return rules


def _save_purify_rules(rules: dict[str, str]) -> None:
    """持久化 `cabin.purify_rules`；为空时写入空串避免残留脏 JSON。"""
    if not rules:
        db_manager.set_setting(PURIFY_RULES_SETTING_KEY, "")
        return
    db_manager.set_setting(PURIFY_RULES_SETTING_KEY, json.dumps(rules, ensure_ascii=False))


def list_purify_presets() -> dict[str, Any]:
    """返回 7 套内置净化预设（被自定义覆盖时 `css` 替换为覆盖规则）与全部自定义规则字典。"""
    rules = _load_purify_rules()
    presets: list[dict[str, Any]] = []
    for item in PURIFY_PRESET_DEFS:
        domain = item["domain"]
        override = rules.get(domain, "")
        presets.append(
            {
                "domain": domain,
                "name": item["name"],
                "description": item["description"],
                "css": override or item["css"],
                "is_builtin": True,
                "has_custom_override": bool(override),
            }
        )
    return {"presets": presets, "custom_rules": rules}


def save_purify_domain_rule(domain: Any, css: Any) -> dict[str, Any]:
    """保存（或清空恢复内置）域名自定义净化 CSS：单域名 ≤ 4000 字、最多 50 条。"""
    normalized = _normalize_purify_domain(domain)
    text = str(css or "")
    if len(text) > PURIFY_DOMAIN_CSS_MAX:
        raise ResourceValidationError(
            f"自定义净化 CSS 最多 {PURIFY_DOMAIN_CSS_MAX} 字，本次 {len(text)} 字，请精简后再保存。"
        )

    rules = _load_purify_rules()
    if not text.strip():
        if normalized in rules:
            rules.pop(normalized, None)
            _save_purify_rules(rules)
        return {"domain": normalized, "css": "", "is_custom": False}

    if normalized not in rules and len(rules) >= PURIFY_DOMAIN_MAX_RULES:
        raise ResourceValidationError(
            f"自定义净化规则最多保存 {PURIFY_DOMAIN_MAX_RULES} 个域名，请先清空不再使用的域名再保存。"
        )
    rules[normalized] = text
    _save_purify_rules(rules)
    return {"domain": normalized, "css": text, "is_custom": True}

