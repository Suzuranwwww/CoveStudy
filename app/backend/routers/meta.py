"""基础信息路由：品牌配置、健康探活、自定义皮肤 CSS、首页大厅插画与软件全局背景壁纸。"""

from __future__ import annotations

import re
import secrets
import time
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Response, UploadFile

from ..core import brand, db_manager
from ..schemas import (
    AppWallpaperStateOut,
    AppWallpaperUploadOut,
    BrandOut,
    HealthOut,
    HeroWallpaperResetOut,
    HeroWallpaperUploadOut,
    SettingsUpdateIn,
    UiSettingsOut,
    UiSettingsUpdate,
)
from ..services import settings_service

router = APIRouter(prefix="/api", tags=["meta"])

ALLOWED_WALLPAPER_EXTS: frozenset[str] = frozenset({".webp", ".png", ".jpg", ".jpeg"})
MAX_WALLPAPER_BYTES = 8 * 1024 * 1024  # 单张图片上限 8MB
HERO_WALLPAPER_PREFIX = "hero_custom_"
APP_WALLPAPER_PREFIX = "app_bg_"
_APP_WALLPAPER_NAME_RE = re.compile(
    r"^app_bg_[A-Za-z0-9_-]+\.(?:webp|png|jpg|jpeg)$",
    re.IGNORECASE,
)
_READ_CHUNK_BYTES = 64 * 1024


def _get_uploads_dir() -> Path:
    """动态解析当前数据目录下的 uploads 路径，保障测试环境完全隔离。"""
    return db_manager.get_data_dir() / "uploads"


def _cleanup_old_wallpapers(
    uploads_dir: Path,
    prefix: str = HERO_WALLPAPER_PREFIX,
    keep: Path | None = None,
) -> None:
    """清理指定前缀的旧上传图片文件，防止本地磁盘堆积。"""
    if not uploads_dir.is_dir():
        return
    keep_resolved = keep.resolve() if keep is not None else None
    for item in uploads_dir.glob(f"{prefix}*"):
        if not item.is_file():
            continue
        if keep_resolved is not None and item.resolve() == keep_resolved:
            continue
        try:
            item.unlink(missing_ok=True)
        except OSError:
            pass


async def _read_validated_image_upload(file: UploadFile, label: str) -> tuple[str, bytes]:
    """校验上传图片扩展名、非空与 8MB 上限，返回 `(ext, raw_bytes)`。"""
    filename_raw = (file.filename or "").strip()
    ext = Path(filename_raw).suffix.lower()
    if ext not in ALLOWED_WALLPAPER_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"{label}格式不支持，仅支持 .webp、.png、.jpg 或 .jpeg 图片。",
        )

    chunks: list[bytes] = []
    total_size = 0
    while True:
        chunk = await file.read(_READ_CHUNK_BYTES)
        if not chunk:
            break
        total_size += len(chunk)
        if total_size > MAX_WALLPAPER_BYTES:
            raise HTTPException(
                status_code=400,
                detail=f"{label}文件超过 8MB 上限，请压缩图片后再上传。",
            )
        chunks.append(chunk)

    if total_size == 0:
        raise HTTPException(
            status_code=400,
            detail="上传的图片文件为空，请重新选择有效图片。",
        )
    return ext, b"".join(chunks)


@router.get("/brand", response_model=BrandOut, summary="读取品牌配置真源")
def read_brand() -> BrandOut:
    """返回软件代号、显示名、窗口标题、副标题与版本号（唯一真源 `app_brand.json`）。"""
    return BrandOut(**brand.get_brand())


@router.get("/health", response_model=HealthOut, summary="启动探活")
def read_health() -> HealthOut:
    """供桌面壳启动探活与冒烟测试：确认服务在线且数据库可用。"""
    return HealthOut(status="ok", version=brand.get_version(), db_ready=db_manager.ping())


@router.get("/theme/custom.css", summary="读取外挂皮肤 CSS")
def read_custom_css() -> Response:
    """存在 `data/custom.css` 时返回其内容，否则返回空字符串（始终 HTTP 200，绝不 404）。"""
    css_path = db_manager.get_data_dir() / "custom.css"
    content = ""
    if css_path.is_file():
        try:
            content = css_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            content = ""
    return Response(content=content, media_type="text/css; charset=utf-8")


@router.post(
    "/theme/hero-wallpaper",
    response_model=HeroWallpaperUploadOut,
    summary="上传自定义首页学习大厅插画",
)
async def upload_hero_wallpaper(file: UploadFile = File(...)) -> HeroWallpaperUploadOut:
    """接收用户上传的图片文件并持久化为首页学习大厅自定义插画，同时清理旧插画。"""
    try:
        ext, raw_bytes = await _read_validated_image_upload(file, "插画")

        uploads_dir = _get_uploads_dir()
        uploads_dir.mkdir(parents=True, exist_ok=True)

        saved_name = f"{HERO_WALLPAPER_PREFIX}{int(time.time())}{ext}"
        target_path = uploads_dir / saved_name
        try:
            target_path.write_bytes(raw_bytes)
        except OSError as exc:
            raise HTTPException(
                status_code=500,
                detail="保存自定义插画失败，请检查本地数据目录写入权限。",
            ) from exc

        _cleanup_old_wallpapers(uploads_dir, prefix=HERO_WALLPAPER_PREFIX, keep=target_path)

        url = f"/uploads/{saved_name}"
        updated = settings_service.update_settings(
            SettingsUpdateIn(
                ui=UiSettingsUpdate(hero_bg_mode="custom", hero_custom_bg=url)
            )
        )
        return HeroWallpaperUploadOut(url=url, ui=UiSettingsOut(**updated["ui"]))
    finally:
        await file.close()


@router.delete(
    "/theme/hero-wallpaper",
    response_model=HeroWallpaperResetOut,
    summary="恢复默认四时段大厅插画",
)
def reset_hero_wallpaper() -> HeroWallpaperResetOut:
    """删除全部自定义大厅插画文件，并将模式重置为自动随四时段变换。"""
    _cleanup_old_wallpapers(_get_uploads_dir(), prefix=HERO_WALLPAPER_PREFIX)
    updated = settings_service.update_settings(
        SettingsUpdateIn(
            ui=UiSettingsUpdate(hero_bg_mode="auto-time", hero_custom_bg="")
        )
    )
    return HeroWallpaperResetOut(ui=UiSettingsOut(**updated["ui"]))


@router.post(
    "/theme/app-wallpapers",
    response_model=AppWallpaperUploadOut,
    summary="上传自定义软件全局背景壁纸",
)
async def upload_app_wallpaper(file: UploadFile = File(...)) -> AppWallpaperUploadOut:
    """上传一张图片加入软件全局壁纸库（上限 12 张）并立即启用为全站背景。"""
    try:
        current_gallery = settings_service.load_app_bg_gallery()
        if len(current_gallery) >= settings_service.APP_BG_GALLERY_MAX:
            raise HTTPException(
                status_code=400,
                detail=f"全局壁纸库最多保存 {settings_service.APP_BG_GALLERY_MAX} 张图片，请先移除不再使用的图片后再上传。",
            )

        ext, raw_bytes = await _read_validated_image_upload(file, "壁纸")

        uploads_dir = _get_uploads_dir()
        uploads_dir.mkdir(parents=True, exist_ok=True)

        saved_name = f"{APP_WALLPAPER_PREFIX}{int(time.time())}_{secrets.token_hex(3)}{ext}"
        target_path = uploads_dir / saved_name
        try:
            target_path.write_bytes(raw_bytes)
        except OSError as exc:
            raise HTTPException(
                status_code=500,
                detail="保存全局背景壁纸失败，请检查本地数据目录写入权限。",
            ) from exc

        url = f"/uploads/{saved_name}"
        settings_service.save_app_bg_gallery([url, *current_gallery])
        updated = settings_service.update_settings(
            SettingsUpdateIn(
                ui=UiSettingsUpdate(app_bg_mode="custom", app_bg_image=url)
            )
        )
        return AppWallpaperUploadOut(url=url, ui=UiSettingsOut(**updated["ui"]))
    finally:
        await file.close()


@router.delete(
    "/theme/app-wallpapers/{filename}",
    response_model=AppWallpaperStateOut,
    summary="删除单张全局背景壁纸",
)
def delete_app_wallpaper(filename: str) -> AppWallpaperStateOut:
    """删除图库中指定的单张全局壁纸；若正处于使用中则自动顺延或恢复纯净底色。"""
    clean_name = (filename or "").strip()
    if not _APP_WALLPAPER_NAME_RE.match(clean_name):
        raise HTTPException(status_code=400, detail="无效的全局壁纸文件名。")

    target_url = f"/uploads/{clean_name}"
    uploads_dir = _get_uploads_dir()
    target_path = uploads_dir / clean_name
    if target_path.is_file():
        try:
            target_path.unlink(missing_ok=True)
        except OSError:
            pass

    current_ui = settings_service.get_settings()["ui"]
    remaining = [u for u in current_ui["app_bg_gallery"] if u != target_url]
    settings_service.save_app_bg_gallery(remaining)

    patch = UiSettingsUpdate()
    if current_ui["app_bg_image"] == target_url:
        if remaining:
            patch.app_bg_image = remaining[0]
        else:
            patch.app_bg_mode = "none"
            patch.app_bg_image = ""
    elif not remaining and current_ui["app_bg_mode"] == "custom":
        patch.app_bg_mode = "none"
        patch.app_bg_image = ""

    updated = settings_service.update_settings(SettingsUpdateIn(ui=patch))
    return AppWallpaperStateOut(ui=UiSettingsOut(**updated["ui"]))


@router.delete(
    "/theme/app-wallpapers",
    response_model=AppWallpaperStateOut,
    summary="清空全部全局背景壁纸并恢复纯净底色",
)
def clear_app_wallpapers() -> AppWallpaperStateOut:
    """清理全部全局壁纸文件（绝不影响首页大厅自定义插画）并切回纯净主题底色。"""
    _cleanup_old_wallpapers(_get_uploads_dir(), prefix=APP_WALLPAPER_PREFIX)
    settings_service.save_app_bg_gallery([])
    updated = settings_service.update_settings(
        SettingsUpdateIn(
            ui=UiSettingsUpdate(app_bg_mode="none", app_bg_image="")
        )
    )
    return AppWallpaperStateOut(ui=UiSettingsOut(**updated["ui"]))
