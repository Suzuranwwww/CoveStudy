"""开源 MOD / 插件生态服务层（Phase 3 · T3.3a）。

三条不可放宽的安全红线：
1. **零 L3 改表**：启停状态存 `app_settings["plugins.enabled_ids"]`，单 MOD 隔离 KV 存
   `app_settings["plugins.storage.<mod_id>"]`，全部复用 `db_manager.get_setting/set_setting`；
2. **零任意代码执行**：只托管静态前端资产（后缀白名单 + 防穿越 + 防符号链接），任何脚本 /
   可执行文件一律拒收；
3. **零本机路径外泄**：对外只暴露 `data/plugins` 相对标签（红线 `N-01`）。

目录约定：
* 用户运行时目录：`db_manager.get_data_dir() / "plugins" / "<mod_id>"`；
* 内置官方示例模板：`APP_DIR / "plugins_bundled" / "<mod_id>"`（只读模板，卸载绝不触碰）。
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Iterable

from ..core import db_manager

# backend/services/plugin_service.py -> parents[2] 即 app/（零硬编码盘符，红线 `N-01`）
BUNDLED_DIR = Path(__file__).resolve().parents[2] / "plugins_bundled"
PLUGINS_DIR_LABEL = "data/plugins"
ENABLED_SETTING_KEY = "plugins.enabled_ids"

PLUGIN_ID_PATTERN = r"^[a-z0-9][a-z0-9_-]{1,47}$"
_PLUGIN_ID_RE = re.compile(PLUGIN_ID_PATTERN)
# 与前端路由 / 系统目录同名的保留字，避免 MOD 抢占宿主入口
RESERVED_PLUGIN_IDS = frozenset(
    {
        "home",
        "goals",
        "copilot",
        "cabin",
        "settings",
        "install-sample",
        "import-zip",
        "assets",
        "storage",
        "system",
        "core",
    }
)

ALLOWED_PERMISSIONS: tuple[str, ...] = (
    "theme",
    "storage",
    "read:goals",
    "read:reflections",
    "read:notes",
    "write:toast",
    # SDK v1.1 新增：剪贴板写入（上限 32000 字）与宿主明示授权后的一键 AI 拆卡
    "clipboard:write",
    "ai:flashcards",
)
# 未知权限报错里展示的合法权限清单（与 ALLOWED_PERMISSIONS 严格同源，避免提示漂移）
ALLOWED_PERMISSIONS_HINT = " / ".join(ALLOWED_PERMISSIONS)
ALLOWED_ICONS = frozenset(
    {"puzzle", "layers", "book-open", "brain", "sparkles", "timer", "cards", "compass", "wrench", "flask"}
)
DEFAULT_ICON = "puzzle"
DEFAULT_ENTRY = "index.html"
DEFAULT_AUTHOR = "社区贡献者"

# 静态资产后缀白名单（纯 Web：页面 / 样式 / 脚本模块 / 图片 / 字体 / 纯文本）
ASSET_EXTENSIONS = frozenset(
    {
        ".json",
        ".html",
        ".htm",
        ".js",
        ".mjs",
        ".css",
        ".svg",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".gif",
        ".woff",
        ".woff2",
        ".ttf",
        ".txt",
        ".md",
    }
)
# 可执行 / 脚本后缀：命中即拒收，并给出通俗中文提示（绝不静默跳过）
FORBIDDEN_EXTENSIONS = frozenset(
    {".py", ".pyc", ".exe", ".dll", ".bat", ".cmd", ".ps1", ".sh", ".vbs", ".msi", ".jar", ".com", ".scr"}
)

MAX_STORAGE_BYTES = 2 * 1024 * 1024  # 2 MB UTF-8（SDK v1.1 扩容，足以承载 4500+ 张原子闪卡）
MAX_ZIP_BYTES = 5 * 1024 * 1024
MAX_ZIP_FILES = 100
MAX_UNZIPPED_BYTES = 15 * 1024 * 1024
MAX_MANIFEST_BYTES = 64 * 1024

JUNK_DIR_NAMES = frozenset({"__macosx"})
JUNK_FILE_NAMES = frozenset({".ds_store", "thumbs.db", "desktop.ini"})
TEMP_DIR_PREFIX = ".tmp-import-"
_SKIP_DIR_NAMES = frozenset({"__pycache__"})

DEV_ORIGINS: tuple[str, ...] = ("http://127.0.0.1:5173", "http://localhost:5173")


class PluginError(Exception):
    """服务层业务异常：携带 HTTP 状态码，由路由层统一翻译成中文 `detail`。"""

    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


# --------------------------------------------------------------------------------------
# 一、路径与小工具
# --------------------------------------------------------------------------------------

def get_plugins_dir() -> Path:
    """用户运行时 MOD 目录（动态跟随 `AI_STUDY_DATA_DIR`，测试 100% 隔离）。"""
    return db_manager.get_data_dir() / "plugins"


def ensure_plugins_dir() -> Path:
    """幂等创建用户 MOD 目录。"""
    path = get_plugins_dir()
    path.mkdir(parents=True, exist_ok=True)
    return path


def _is_within(path: Path, base: Path) -> bool:
    """判断 path 是否严格位于 base 之内（用于删除前的越界拦截）。"""
    try:
        target = path.resolve()
        root = base.resolve()
    except OSError:
        return False
    return target != root and root in target.parents


def _safe_child(base: Path, rel_path: str) -> Path | None:
    """在基准目录内安全解析相对路径，越界（路径穿越）返回 None。"""
    try:
        base_resolved = base.resolve()
        target = (base / rel_path).resolve()
    except OSError:
        return None
    if target == base_resolved or base_resolved in target.parents:
        return target
    return None


def _has_symlink(base: Path, rel_path: str) -> bool:
    """逐段检查相对路径中是否存在符号链接（防止指向目录外文件）。"""
    current = base
    for part in rel_path.split("/"):
        if not part:
            return True
        current = current / part
        try:
            if current.is_symlink():
                return True
        except OSError:
            return True
    return False


def is_valid_plugin_id(mod_id: str) -> bool:
    """MOD 标识合法性（正则 + 保留字）。"""
    text = (mod_id or "").strip()
    return bool(_PLUGIN_ID_RE.match(text)) and text not in RESERVED_PLUGIN_IDS


def _require_plugin_id(mod_id: str) -> str:
    """校验 MOD 标识，非法直接抛 400 中文提示。"""
    text = (mod_id or "").strip()
    if not _PLUGIN_ID_RE.match(text):
        raise PluginError(
            "MOD 标识不合法：仅允许 2~48 位小写字母、数字、连字符与下划线，且必须以字母或数字开头。",
            400,
        )
    if text in RESERVED_PLUGIN_IDS:
        raise PluginError(f"“{text}”是系统保留标识，不能作为 MOD 标识。", 400)
    return text


def _storage_key(mod_id: str) -> str:
    return f"plugins.storage.{mod_id}"


def _read_text_file(path: Path) -> str:
    """按 UTF-8 读取文本，失败抛 400 中文提示（绝不把 OSError 抛成 500）。"""
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise PluginError("manifest.json 无法按 UTF-8 解码，请另存为 UTF-8 编码后重试。", 400) from exc
    except OSError as exc:
        raise PluginError("manifest.json 读取失败，请检查文件权限后重试。", 400) from exc


# --------------------------------------------------------------------------------------
# 二、启停状态（零改表：app_settings["plugins.enabled_ids"]）
# --------------------------------------------------------------------------------------

def get_enabled_ids() -> list[str]:
    """读取已启用 MOD 列表（任何脏数据都安全回落为空列表）。"""
    raw = db_manager.get_setting(ENABLED_SETTING_KEY, "")
    if not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    result: list[str] = []
    for item in data:
        text = item.strip() if isinstance(item, str) else ""
        if is_valid_plugin_id(text) and text not in result:
            result.append(text)
    return result


def _save_enabled_ids(ids: Iterable[str]) -> None:
    """写回已启用 MOD 列表（保持顺序去重）。"""
    cleaned: list[str] = []
    for item in ids:
        text = str(item or "").strip()
        if is_valid_plugin_id(text) and text not in cleaned:
            cleaned.append(text)
    db_manager.set_setting(ENABLED_SETTING_KEY, json.dumps(cleaned, ensure_ascii=False))


def _set_enabled(mod_id: str, enabled: bool) -> None:
    """把单个 MOD 加入 / 移出启用列表（幂等）。"""
    ids = get_enabled_ids()
    if enabled and mod_id not in ids:
        ids.append(mod_id)
        _save_enabled_ids(ids)
    elif not enabled and mod_id in ids:
        _save_enabled_ids([item for item in ids if item != mod_id])


# --------------------------------------------------------------------------------------
# 三、manifest.json 强校验
# --------------------------------------------------------------------------------------

def _read_manifest_file(mod_dir: Path) -> dict[str, Any]:
    """读取并解析 `manifest.json`，缺文件 / 非 UTF-8 / 非 JSON 对象都抛 400 中文提示。"""
    manifest_file = mod_dir / "manifest.json"
    if not manifest_file.is_file():
        raise PluginError("缺少 manifest.json 清单文件，请按 MOD SDK 规范补齐后重试。", 400)
    try:
        if manifest_file.stat().st_size > MAX_MANIFEST_BYTES:
            raise PluginError("manifest.json 体积异常（超过 64 KB），请精简后重试。", 400)
    except OSError as exc:
        raise PluginError("manifest.json 读取失败，请检查文件权限后重试。", 400) from exc
    try:
        data = json.loads(_read_text_file(manifest_file))
    except ValueError as exc:
        raise PluginError("manifest.json 不是合法 JSON，请检查括号、逗号与引号。", 400) from exc
    if not isinstance(data, dict):
        raise PluginError("manifest.json 顶层必须是 JSON 对象。", 400)
    return data


def _normalize_permissions(value: Any) -> list[str]:
    """权限白名单校验：未知权限必须判失败（严禁静默忽略）。"""
    if value is None:
        return ["theme"]
    if not isinstance(value, list):
        raise PluginError("permissions 必须是数组，例如 [\"theme\", \"storage\"]。", 400)
    permissions: list[str] = []
    unknown: list[str] = []
    for item in value:
        text = str(item or "").strip()
        if not text:
            continue
        if text not in ALLOWED_PERMISSIONS:
            unknown.append(text)
            continue
        if text not in permissions:
            permissions.append(text)
    if unknown:
        raise PluginError(
            "manifest.json 声明了 SDK v1.1 尚不支持的权限：" + "、".join(sorted(set(unknown)))
            + f"。当前仅支持 {ALLOWED_PERMISSIONS_HINT} 八项，请删除后再试。",
            400,
        )
    return permissions


def _normalize_entry(value: Any, mod_dir: Path) -> str:
    """入口校验：相对路径、防穿越、只许 .html/.htm 且文件真实存在。"""
    text = str(value or "").strip() or DEFAULT_ENTRY
    if "\\" in text:
        raise PluginError("entry 必须是正斜杠相对路径，不能包含反斜杠。", 400)
    if text.startswith("/") or re.match(r"^[A-Za-z]:", text):
        raise PluginError("entry 必须是 MOD 目录内的相对路径，不能是绝对路径。", 400)
    if any(part in ("..", "") for part in text.split("/")):
        raise PluginError("entry 不能包含 .. 或空路径片段（疑似路径穿越）。", 400)
    if PurePosixPath(text).suffix.lower() not in (".html", ".htm"):
        raise PluginError("entry 必须指向 .html 或 .htm 页面。", 400)
    target = _safe_child(mod_dir, text)
    if target is None:
        raise PluginError("entry 指向 MOD 目录之外，已拒绝。", 400)
    if _has_symlink(mod_dir, text):
        raise PluginError("entry 不能是符号链接。", 400)
    if not target.is_file():
        raise PluginError(f"入口文件 {text} 不存在，请检查打包是否漏带该文件。", 400)
    return text


def normalize_manifest(raw: dict[str, Any], mod_dir: Path, dir_name: str | None = None) -> dict[str, Any]:
    """把原始清单规范化为强契约结构，任一硬性字段不合法即抛 400 中文提示。"""
    expected_dir = dir_name or mod_dir.name
    mod_id = str(raw.get("id") or "").strip()
    if not mod_id:
        raise PluginError("manifest.json 缺少 id 字段。", 400)
    if not _PLUGIN_ID_RE.match(mod_id):
        raise PluginError("id 格式不合法：仅允许 2~48 位小写字母、数字、连字符与下划线，且必须以字母或数字开头。", 400)
    if mod_id in RESERVED_PLUGIN_IDS:
        raise PluginError(f"id“{mod_id}”是系统保留标识，请更换。", 400)
    if mod_id != expected_dir:
        raise PluginError(f"id“{mod_id}”与目录名“{expected_dir}”不一致，请改成一致后重试。", 400)

    name = str(raw.get("name") or "").strip()
    if not name:
        raise PluginError("manifest.json 缺少 name（MOD 名称）字段。", 400)
    if len(name) > 40:
        raise PluginError(f"name 过长（{len(name)} 字），最多 40 字。", 400)

    version = str(raw.get("version") or "").strip()
    if not version:
        raise PluginError("manifest.json 缺少 version 字段（推荐 SemVer，如 1.0.0）。", 400)
    if len(version) > 24:
        raise PluginError(f"version 过长（{len(version)} 字），最多 24 字。", 400)

    icon = str(raw.get("icon") or "").strip()
    if icon not in ALLOWED_ICONS:
        icon = DEFAULT_ICON

    return {
        "id": mod_id,
        "name": name,
        "version": version,
        "description": str(raw.get("description") or "").strip()[:200],
        "author": str(raw.get("author") or "").strip()[:60] or DEFAULT_AUTHOR,
        "entry": _normalize_entry(raw.get("entry"), mod_dir),
        "icon": icon,
        "permissions": _normalize_permissions(raw.get("permissions")),
        "min_app_version": str(raw.get("min_app_version") or "").strip()[:24],
    }


# --------------------------------------------------------------------------------------
# 四、目录统计与单条信息构建（损坏目录绝不抛 500）
# --------------------------------------------------------------------------------------

def _dir_stats(mod_dir: Path) -> tuple[int, float]:
    """统计目录内有效文件数与体积（KB），忽略缓存目录与临时目录。"""
    file_count = 0
    total_bytes = 0
    for current, dirnames, filenames in os.walk(mod_dir):
        dirnames[:] = [name for name in dirnames if name not in _SKIP_DIR_NAMES and not name.startswith(".")]
        for filename in filenames:
            file_count += 1
            try:
                total_bytes += (Path(current) / filename).stat().st_size
            except OSError:
                continue
    return file_count, round(total_bytes / 1024, 1)


def _entry_url(mod_id: str, entry: str) -> str:
    return f"/api/plugins/{mod_id}/assets/{entry}"


def _build_plugin_info(mod_dir: Path, enabled_ids: Iterable[str]) -> dict[str, Any]:
    """构建单条 MOD 信息；清单缺失 / 损坏 / 不一致时返回 `valid=False` + 中文 error。"""
    mod_id = mod_dir.name
    enabled_set = set(enabled_ids)
    info: dict[str, Any] = {
        "id": mod_id,
        "name": mod_id,
        "version": "",
        "description": "",
        "author": "",
        "entry": DEFAULT_ENTRY,
        "icon": DEFAULT_ICON,
        "permissions": [],
        "min_app_version": "",
        "enabled": False,
        "valid": False,
        "error": "",
        "is_bundled_sample": False,
        "entry_url": "",
        "file_count": 0,
        "size_kb": 0.0,
    }
    file_count, size_kb = _dir_stats(mod_dir)
    info["file_count"] = file_count
    info["size_kb"] = size_kb
    try:
        manifest = normalize_manifest(_read_manifest_file(mod_dir), mod_dir)
    except PluginError as exc:
        info["error"] = str(exc)
        return info
    info.update(manifest)
    info["valid"] = True
    info["enabled"] = mod_id in enabled_set
    info["is_bundled_sample"] = (BUNDLED_DIR / mod_id).is_dir()
    info["entry_url"] = _entry_url(mod_id, manifest["entry"])
    return info


def list_bundled_samples() -> list[dict[str, Any]]:
    """扫描内置示例模板目录，返回可一键安装的官方示例（损坏模板自动跳过）。"""
    if not BUNDLED_DIR.is_dir():
        return []
    installed_root = get_plugins_dir()
    samples: list[dict[str, Any]] = []
    for entry in sorted(BUNDLED_DIR.iterdir(), key=lambda item: item.name):
        if not entry.is_dir() or entry.is_symlink():
            continue
        try:
            manifest = normalize_manifest(_read_manifest_file(entry), entry)
        except (PluginError, OSError):
            continue
        samples.append(
            {
                "id": manifest["id"],
                "name": manifest["name"],
                "version": manifest["version"],
                "description": manifest["description"],
                "author": manifest["author"],
                "icon": manifest["icon"],
                "permissions": manifest["permissions"],
                "installed": (installed_root / manifest["id"]).is_dir(),
            }
        )
    return samples


def list_plugins() -> dict[str, Any]:
    """扫描用户 MOD 目录：已启用优先、再按 id 升序；任何损坏目录都不影响整体返回。"""
    root = ensure_plugins_dir()
    enabled_ids = get_enabled_ids()
    plugins: list[dict[str, Any]] = []
    try:
        entries = sorted(root.iterdir(), key=lambda item: item.name)
    except OSError:
        entries = []
    for entry in entries:
        if entry.name.startswith(".") or entry.name in _SKIP_DIR_NAMES:
            continue
        try:
            if entry.is_symlink() or not entry.is_dir():
                continue
            plugins.append(_build_plugin_info(entry, enabled_ids))
        except OSError:
            continue
    plugins.sort(key=lambda item: (0 if item["enabled"] else 1, item["id"]))
    return {
        "plugins_dir_label": PLUGINS_DIR_LABEL,
        "plugins": plugins,
        "bundled_samples": list_bundled_samples(),
    }


def get_plugin(mod_id: str) -> dict[str, Any]:
    """读取单个已安装 MOD 信息；非法标识 400、未安装 404。"""
    plugin_id = _require_plugin_id(mod_id)
    mod_dir = get_plugins_dir() / plugin_id
    if mod_dir.is_symlink() or not mod_dir.is_dir():
        raise PluginError("该 MOD 尚未安装，请先安装或导入。", 404)
    return _build_plugin_info(mod_dir, get_enabled_ids())


# --------------------------------------------------------------------------------------
# 五、安装 / 卸载 / 启停
# --------------------------------------------------------------------------------------

def _remove_tree(path: Path) -> None:
    """受限删除：只允许删除用户 `plugins/` 下的目录（绝不触碰 `plugins_bundled/`）。"""
    if not _is_within(path, get_plugins_dir()):
        raise PluginError("拒绝删除 MOD 目录之外的路径。", 403)
    try:
        shutil.rmtree(path)
    except OSError as exc:
        raise PluginError("删除 MOD 目录失败，请关闭可能占用该目录的程序后重试。", 500) from exc


def _copy_bundled_tree(src: Path, dest: Path) -> None:
    """把内置模板只读复制到用户目录（跳过缓存与系统残留）。"""
    try:
        shutil.copytree(
            src,
            dest,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store", "Thumbs.db", "desktop.ini"),
        )
    except OSError as exc:
        raise PluginError("安装失败：无法写入用户 MOD 目录，请检查磁盘权限与剩余空间。", 500) from exc


def install_sample(sample_id: str = "official-flashcards", enable: bool = True, overwrite: bool = False) -> dict[str, Any]:
    """一键安装内置官方示例 MOD：示例不存在 404、已存在且不覆盖 409。"""
    plugin_id = _require_plugin_id(sample_id)
    src = BUNDLED_DIR / plugin_id
    if src.is_symlink() or not src.is_dir():
        raise PluginError("未找到该内置示例 MOD，请确认示例名称是否正确。", 404)
    try:
        manifest = normalize_manifest(_read_manifest_file(src), src)
    except PluginError as exc:
        raise PluginError(f"内置示例清单异常：{exc}", 400) from exc

    root = ensure_plugins_dir()
    dest = root / manifest["id"]
    if dest.exists() or dest.is_symlink():
        if not overwrite:
            raise PluginError("该 MOD 已安装。如需覆盖，请勾选“覆盖已有 MOD”后重试。", 409)
        _remove_tree(dest)

    _copy_bundled_tree(src, dest)
    try:
        normalize_manifest(_read_manifest_file(dest), dest)
    except PluginError as exc:
        _remove_tree(dest)
        raise PluginError(f"示例安装后校验失败，已回滚：{exc}", 500) from exc

    _set_enabled(manifest["id"], bool(enable))
    return _build_plugin_info(dest, get_enabled_ids())


def delete_plugin(mod_id: str, clear_storage: bool = False) -> dict[str, Any]:
    """卸载 MOD：只删用户目录并移出启用列表；`clear_storage=True` 时清空隔离存储。"""
    plugin_id = _require_plugin_id(mod_id)
    mod_dir = get_plugins_dir() / plugin_id
    if mod_dir.is_symlink() or not mod_dir.is_dir():
        raise PluginError("该 MOD 尚未安装，无需卸载。", 404)
    _remove_tree(mod_dir)
    _set_enabled(plugin_id, False)
    cleared = False
    if clear_storage:
        db_manager.set_setting(_storage_key(plugin_id), "")
        cleared = True
    return {"deleted": True, "id": plugin_id, "cleared_storage": cleared}


def set_plugin_enabled(mod_id: str, enabled: bool) -> dict[str, Any]:
    """启用 / 停用 MOD；清单无效时禁止启用（400 中文提示）。"""
    info = get_plugin(mod_id)
    if enabled and not info["valid"]:
        raise PluginError(f"该 MOD 清单校验未通过，无法启用：{info['error']}", 400)
    _set_enabled(info["id"], bool(enabled))
    info["enabled"] = bool(enabled)
    return info


# --------------------------------------------------------------------------------------
# 六、单 MOD 隔离 KV 存储（零改表：app_settings["plugins.storage.<mod_id>"]）
# --------------------------------------------------------------------------------------

def get_plugin_storage(mod_id: str) -> dict[str, Any]:
    """读取隔离存储（未安装 404；历史脏数据安全回落为空对象）。"""
    info = get_plugin(mod_id)
    raw = db_manager.get_setting(_storage_key(info["id"]), "")
    data: dict[str, Any] = {}
    if raw.strip():
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            data = parsed
    return {"mod_id": info["id"], "data": data, "size_bytes": len(raw.encode("utf-8")) if raw else 0}


def set_plugin_storage(mod_id: str, data: dict[str, Any]) -> dict[str, Any]:
    """写入隔离存储：未安装 404、未启用 403、超 2 MB 400。"""
    info = get_plugin(mod_id)
    if not info["enabled"]:
        raise PluginError("该 MOD 尚未启用，请先在设置中心启用后再写入数据。", 403)
    if not isinstance(data, dict):
        raise PluginError("存储内容必须是 JSON 对象。", 400)
    try:
        serialized = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise PluginError("存储内容包含无法序列化为 JSON 的值。", 400) from exc
    size_bytes = len(serialized.encode("utf-8"))
    if size_bytes > MAX_STORAGE_BYTES:
        raise PluginError(
            f"存储内容过大（{size_bytes} 字节），单个 MOD 上限为 2 MB，请清理后再保存。",
            400,
        )
    db_manager.set_setting(_storage_key(info["id"]), serialized)
    return {"mod_id": info["id"], "data": data, "size_bytes": size_bytes}


# --------------------------------------------------------------------------------------
# 七、沙箱静态资产解析与防外泄响应头
# --------------------------------------------------------------------------------------

def resolve_plugin_asset(mod_id: str, asset_path: str) -> Path:
    """解析并校验 MOD 静态资产路径。

    校验顺序：非法 id 400 → 未安装 404 → 清单无效 400 → 未启用 403 →
    路径穿越 / 符号链接 / 后缀不在白名单 403 → 文件不存在 404。
    """
    plugin_id = _require_plugin_id(mod_id)
    mod_dir = get_plugins_dir() / plugin_id
    if mod_dir.is_symlink() or not mod_dir.is_dir():
        raise PluginError("该 MOD 尚未安装。", 404)

    try:
        manifest = normalize_manifest(_read_manifest_file(mod_dir), mod_dir)
    except PluginError as exc:
        raise PluginError(f"该 MOD 清单校验未通过，已停止加载：{exc}", 400) from exc
    if plugin_id not in get_enabled_ids():
        raise PluginError("该 MOD 尚未启用，请先在设置中心启用。", 403)

    raw_path = (asset_path or "").strip()
    if not raw_path:
        raw_path = manifest["entry"]
    if "\\" in raw_path:
        raise PluginError("资源路径不合法（疑似路径穿越）。", 403)
    if raw_path.startswith("/") or re.match(r"^[A-Za-z]:", raw_path):
        raise PluginError("资源路径不合法（疑似路径穿越）。", 403)
    if any(part in ("..", "") for part in raw_path.split("/")):
        raise PluginError("资源路径不合法（疑似路径穿越）。", 403)

    suffix = PurePosixPath(raw_path).suffix.lower()
    if suffix not in ASSET_EXTENSIONS:
        raise PluginError(
            f"不允许访问该类型文件（{suffix or '无扩展名'}）。MOD 仅支持 html/js/css/图片/字体等静态前端资产。",
            403,
        )
    if _has_symlink(mod_dir, raw_path):
        raise PluginError("资源路径不合法（不允许符号链接）。", 403)

    target = _safe_child(mod_dir, raw_path)
    if target is None:
        raise PluginError("资源路径不合法（疑似路径穿越）。", 403)
    if not target.is_file():
        raise PluginError("资源不存在。", 404)
    return target


def build_asset_headers(mod_id: str, origin: str) -> dict[str, str]:
    """构造防外泄响应头：CSP 锁定当前 MOD 资产前缀，禁止任何外网回传与直连。"""
    origins: list[str] = []
    for item in [origin.strip().rstrip("/")] + list(DEV_ORIGINS):
        if item and item not in origins:
            origins.append(item)

    asset_prefixes: list[str] = []
    for item in origins:
        source = f"{item}/api/plugins/{mod_id}/assets/"
        if source not in asset_prefixes:
            asset_prefixes.append(source)
    prefixes = " ".join(asset_prefixes)

    csp = "; ".join(
        [
            "default-src 'none'",
            f"script-src {prefixes} 'unsafe-inline'",
            f"style-src {prefixes} 'unsafe-inline'",
            f"img-src {prefixes} data: blob:",
            f"font-src {prefixes} data:",
            f"media-src {prefixes} data: blob:",
            "connect-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            f"frame-ancestors {' '.join(origins)}",
        ]
    )
    return {
        "Content-Security-Policy": csp,
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    }


# --------------------------------------------------------------------------------------
# 八、`.zip` 安全导入（仅标准库 zipfile，防 ZipSlip / 符号链接 / 压缩炸弹）
# --------------------------------------------------------------------------------------

def _is_junk_entry(name: str) -> bool:
    """系统打包残留（`__MACOSX/`、`.DS_Store`、`Thumbs.db`）静默忽略。"""
    parts = [part for part in name.split("/") if part]
    if any(part.lower() in JUNK_DIR_NAMES for part in parts):
        return True
    return bool(parts) and parts[-1].lower() in JUNK_FILE_NAMES


def _guard_zip_entry(name: str, info: zipfile.ZipInfo) -> None:
    """逐条拦截越界路径、符号链接与可执行 / 非白名单后缀。"""
    if "\\" in name:
        raise PluginError("压缩包内含反斜杠路径，已拒绝安装。请用标准 ZIP 工具重新打包。", 400)
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise PluginError("压缩包内含绝对路径条目，已拒绝安装。", 400)
    if any(part == ".." for part in name.split("/")):
        raise PluginError("压缩包内含越界路径（..），已拒绝安装。", 400)
    mode = (info.external_attr >> 16) & 0o170000
    if mode == 0o120000:
        raise PluginError("压缩包内含符号链接，出于安全考虑已拒绝安装。", 400)
    suffix = PurePosixPath(name).suffix.lower()
    if suffix in FORBIDDEN_EXTENSIONS:
        raise PluginError(
            f"压缩包内含可执行 / 脚本文件（{suffix}），MOD 只能包含静态前端资产，已拒绝安装。",
            400,
        )
    if suffix not in ASSET_EXTENSIONS:
        raise PluginError(
            f"压缩包内含不支持的文件类型（{suffix or name}）。仅允许 html/js/css/图片/字体/纯文本等静态资产。",
            400,
        )


def _detect_root_prefix(names: list[str]) -> str:
    """识别平铺根（`manifest.json` 在顶层）或单层包裹目录（如 `my-mod-main/`）。"""
    if "manifest.json" in names:
        return ""
    top_dirs = {name.split("/", 1)[0] for name in names if "/" in name}
    if len(top_dirs) == 1:
        top = next(iter(top_dirs))
        if f"{top}/manifest.json" in names:
            return f"{top}/"
    raise PluginError(
        "压缩包内未找到 manifest.json。请把清单放在压缩包根目录，或统一放在同一层文件夹内后重新打包。",
        400,
    )


def import_zip(raw: bytes, filename: str = "", enable: bool = True, overwrite: bool = False) -> dict[str, Any]:
    """安装 `.zip` 社区 MOD 包：先落临时目录完整校验，全部通过后再落位，失败绝不留垃圾目录。"""
    if not raw:
        raise PluginError("上传的压缩包为空，请重新选择文件。", 400)
    if len(raw) > MAX_ZIP_BYTES:
        raise PluginError(
            f"压缩包超过 5 MB 上限（当前 {len(raw) / 1048576:.2f} MB），请精简后重试。",
            400,
        )
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except (zipfile.BadZipFile, OSError) as exc:
        raise PluginError("文件不是合法的 ZIP 压缩包，请重新打包后再上传。", 400) from exc

    root = ensure_plugins_dir()
    temp_root = root / f"{TEMP_DIR_PREFIX}{uuid.uuid4().hex[:8]}"
    with archive:
        file_infos: list[zipfile.ZipInfo] = []
        declared_bytes = 0
        for info in archive.infolist():
            if info.is_dir():
                continue
            if _is_junk_entry(info.filename):
                continue
            _guard_zip_entry(info.filename, info)
            file_infos.append(info)
            declared_bytes += max(info.file_size, 0)
        if not file_infos:
            raise PluginError("压缩包内没有可用的静态资产文件。", 400)
        if len(file_infos) > MAX_ZIP_FILES:
            raise PluginError(f"压缩包文件数量超过 {MAX_ZIP_FILES} 个上限，请精简后重试。", 400)
        if declared_bytes > MAX_UNZIPPED_BYTES:
            raise PluginError("解压后总体积超过 15 MB 上限，请精简素材后重试。", 400)

        prefix = _detect_root_prefix([info.filename for info in file_infos])
        manifest_name = f"{prefix}manifest.json"
        try:
            manifest_bytes = archive.read(manifest_name)
        except KeyError as exc:
            raise PluginError("压缩包内未找到 manifest.json，请补齐后重新打包。", 400) from exc
        if len(manifest_bytes) > MAX_MANIFEST_BYTES:
            raise PluginError("manifest.json 体积异常（超过 64 KB），请精简后重试。", 400)
        try:
            raw_manifest = json.loads(manifest_bytes.decode("utf-8"))
        except UnicodeDecodeError as exc:
            raise PluginError("manifest.json 必须使用 UTF-8 编码，请另存后重试。", 400) from exc
        except ValueError as exc:
            raise PluginError("manifest.json 不是合法 JSON，请检查括号、逗号与引号。", 400) from exc
        if not isinstance(raw_manifest, dict):
            raise PluginError("manifest.json 顶层必须是 JSON 对象。", 400)
        candidate_id = str(raw_manifest.get("id") or "").strip()
        if not _PLUGIN_ID_RE.match(candidate_id) or candidate_id in RESERVED_PLUGIN_IDS:
            raise PluginError("manifest.json 的 id 不合法：仅允许 2~48 位小写字母、数字、连字符与下划线。", 400)

        try:
            payload_dir = temp_root / candidate_id
            payload_dir.mkdir(parents=True, exist_ok=False)
            written = 0
            for info in file_infos:
                rel_path = info.filename[len(prefix) :].lstrip("/") if prefix else info.filename.lstrip("/")
                if not rel_path:
                    continue
                target = _safe_child(payload_dir, rel_path)
                if target is None:
                    raise PluginError("压缩包内含越界路径，已拒绝安装。", 400)
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as source, open(target, "wb") as sink:
                    while True:
                        chunk = source.read(65536)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > MAX_UNZIPPED_BYTES:
                            raise PluginError("解压后总体积超过 15 MB 上限，已拒绝安装。", 400)
                        sink.write(chunk)

            manifest = normalize_manifest(_read_manifest_file(payload_dir), payload_dir)
            dest = root / manifest["id"]
            if dest.exists() or dest.is_symlink():
                if not overwrite:
                    raise PluginError("该 MOD 已安装。如需覆盖，请勾选覆盖后重试。", 409)
                _remove_tree(dest)
            try:
                os.replace(payload_dir, dest)
            except OSError as exc:
                raise PluginError("安装失败：无法写入用户 MOD 目录，请检查磁盘权限与剩余空间。", 500) from exc
        finally:
            if temp_root.exists():
                shutil.rmtree(temp_root, ignore_errors=True)

    _set_enabled(manifest["id"], bool(enable))
    return _build_plugin_info(root / manifest["id"], get_enabled_ids())
