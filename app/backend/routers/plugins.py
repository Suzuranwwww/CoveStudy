"""MOD 插件生态路由（`/api/plugins`，Phase 3 · T3.3a）。

九个端点严格对齐 `docs/contracts/PHASE3_MOD_SDK_API.md` 第三节：
* **注册顺序铁律**：静态路由 `/install-sample`、`/import-zip` 必须先于 `/{mod_id}` 注册；
* 静态资产路由补齐 Windows 常缺失的 MIME（`.js` / `.mjs` / `.css` / `.svg` / `.webp` / `.woff2` 等），
  并附加 CSP、`Access-Control-Allow-Origin: *`、`nosniff`、`no-store`；
* 服务层 `PluginError` 统一翻译成 `{"detail": 中文提示}`。
"""

from __future__ import annotations

from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse

from ..schemas import (
    PluginDeleteOut,
    PluginEnabledIn,
    PluginInfoOut,
    PluginInstallSampleIn,
    PluginListOut,
    PluginStorageOut,
    PluginStorageUpdateIn,
)
from ..services import plugin_service

router = APIRouter(prefix="/api/plugins", tags=["plugins"])

# Windows 注册表常缺失的静态资产 MIME 映射，显式兜底避免浏览器拒绝加载 ES Module / 字体
_ASSET_MEDIA_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}


def _http_error(exc: plugin_service.PluginError) -> HTTPException:
    """把服务层业务异常翻译成对应状态码的中文 `detail`。"""
    return HTTPException(status_code=exc.status_code, detail=str(exc))


# --------------------------------------------------------------------------------------
# 一、列表 / 安装（静态路由，必须在 `/{mod_id}` 之前注册）
# --------------------------------------------------------------------------------------

@router.get("", response_model=PluginListOut, summary="MOD 列表（含内置示例模板）")
def read_plugins() -> PluginListOut:
    """扫描用户 `data/plugins` 与内置示例；损坏目录返回 `valid=false` 不抛 500。"""
    return PluginListOut(**plugin_service.list_plugins())


@router.post("/install-sample", response_model=PluginInfoOut, summary="一键安装内置官方示例 MOD")
def install_sample(payload: PluginInstallSampleIn | None = None) -> PluginInfoOut:
    """复制内置模板到用户目录；示例不存在 404、已存在且不覆盖 409。"""
    data = payload or PluginInstallSampleIn()
    try:
        info = plugin_service.install_sample(
            sample_id=data.sample_id, enable=data.enable, overwrite=data.overwrite
        )
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc
    return PluginInfoOut(**info)


@router.post("/import-zip", response_model=PluginInfoOut, summary="上传安装 .zip 社区 MOD 包")
async def import_zip(
    file: UploadFile = File(..., description="MOD 压缩包（≤ 5 MB，仅静态前端资产）"),
    enable: bool = Query(default=True, description="安装后是否立即启用"),
    overwrite: bool = Query(default=False, description="同 ID 已安装时是否覆盖"),
) -> PluginInfoOut:
    """先解压到临时目录完整校验，全部通过后再落位；失败清理临时目录，绝不留垃圾。"""
    try:
        raw = await file.read(plugin_service.MAX_ZIP_BYTES + 1)
    finally:
        await file.close()
    try:
        info = plugin_service.import_zip(
            raw, filename=file.filename or "", enable=enable, overwrite=overwrite
        )
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc
    return PluginInfoOut(**info)


# --------------------------------------------------------------------------------------
# 二、单个 MOD 详情 / 启停 / 卸载
# --------------------------------------------------------------------------------------

@router.get("/{mod_id}", response_model=PluginInfoOut, summary="MOD 详情")
def read_plugin(mod_id: str) -> PluginInfoOut:
    """`mod_id` 非法 400，未安装 404。"""
    try:
        return PluginInfoOut(**plugin_service.get_plugin(mod_id))
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc


@router.put("/{mod_id}/enabled", response_model=PluginInfoOut, summary="启用 / 停用 MOD")
def update_plugin_enabled(mod_id: str, payload: PluginEnabledIn) -> PluginInfoOut:
    """启用校验清单有效性（无效 400）；状态持久化到 `app_settings["plugins.enabled_ids"]`。"""
    try:
        return PluginInfoOut(**plugin_service.set_plugin_enabled(mod_id, payload.enabled))
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc


@router.delete("/{mod_id}", response_model=PluginDeleteOut, summary="卸载 MOD")
def delete_plugin(mod_id: str, clear_storage: bool = Query(default=False)) -> PluginDeleteOut:
    """只删用户目录并移出启用列表，绝不触碰 `plugins_bundled/`。"""
    try:
        return PluginDeleteOut(**plugin_service.delete_plugin(mod_id, clear_storage=clear_storage))
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc


# --------------------------------------------------------------------------------------
# 三、隔离 KV 存储
# --------------------------------------------------------------------------------------

@router.get("/{mod_id}/storage", response_model=PluginStorageOut, summary="读取 MOD 隔离存储")
def read_plugin_storage(mod_id: str) -> PluginStorageOut:
    """未安装 404；历史脏数据安全回落为空对象。"""
    try:
        return PluginStorageOut(**plugin_service.get_plugin_storage(mod_id))
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc


@router.put("/{mod_id}/storage", response_model=PluginStorageOut, summary="写入 MOD 隔离存储")
def update_plugin_storage(mod_id: str, payload: PluginStorageUpdateIn) -> PluginStorageOut:
    """未安装 404、未启用 403、序列化后超 256 KB 400。"""
    try:
        return PluginStorageOut(**plugin_service.set_plugin_storage(mod_id, payload.data))
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc


# --------------------------------------------------------------------------------------
# 四、沙箱静态资产托管（防外泄响应头 + 路径穿越 / 后缀白名单）
# --------------------------------------------------------------------------------------

@router.get("/{mod_id}/assets/{asset_path:path}", summary="MOD 静态资产（沙箱托管）")
def read_plugin_asset(mod_id: str, asset_path: str, request: Request) -> FileResponse:
    """仅允许有效且已启用的 MOD 访问；响应头锁定 CSP，100% 杜绝外网回传。"""
    try:
        target = plugin_service.resolve_plugin_asset(mod_id, asset_path)
    except plugin_service.PluginError as exc:
        raise _http_error(exc) from exc
    origin = f"{request.url.scheme}://{request.url.netloc}"
    return FileResponse(
        target,
        media_type=_ASSET_MEDIA_TYPES.get(target.suffix.lower(), "application/octet-stream"),
        headers=plugin_service.build_asset_headers(mod_id, origin),
    )
