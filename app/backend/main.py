"""AI Study Core 后端应用入口（FastAPI）。

职责：
1. 组装 Phase 1 全部 REST 路由、CORS 与静态资源（`/assets`、`/uploads`、SPA 回退）；
2. 把参数校验错误、业务错误与未知异常统一翻译成 `{"detail": "通俗中文提示"}`；
3. 启动时初始化 SQLite（幂等），数据库路径完全由 `AI_STUDY_DB_PATH` 动态决定。

启动方式（在 `02_AI_Copilot_App` 目录下）：
    .venv\\Scripts\\python.exe -m uvicorn backend.main:app --host 127.0.0.1 --port 8501
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from .core import brand, db_manager
from .routers import (
    ai,
    asr,
    calendar,
    data,
    focus,
    goals,
    home,
    llm,
    meta,
    plugins,
    reflections,
    resources,
    settings,
    skills,
    tasks,
)

logger = logging.getLogger("ai_study.main")

# backend/main.py -> parents[1] 即 02_AI_Copilot_App/（红线 `N-01`：零硬编码绝对路径）
APP_DIR = Path(__file__).resolve().parents[1]
ASSETS_DIR = APP_DIR / "assets"
DIST_DIR = APP_DIR / "frontend" / "dist"
DIST_INDEX = DIST_DIR / "index.html"

DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"]
RESERVED_PREFIXES = ("api/", "assets/", "uploads/")

# Windows 注册表常缺失 webp/woff2 的 MIME 映射，这里显式兜底，避免浏览器拒绝加载
_MEDIA_TYPES = {
    ".webp": "image/webp",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".html": "text/html; charset=utf-8",
}


# --------------------------------------------------------------------------------------
# 一、异常翻译：任何错误都返回通俗中文
# --------------------------------------------------------------------------------------

def _field_name(loc: tuple) -> str:
    """把校验错误定位信息转成可读字段名。"""
    parts = [str(item) for item in loc if item not in ("body", "query", "path")]
    return ".".join(parts) or "参数"


def _zh_validation_message(exc: RequestValidationError) -> str:
    """把 Pydantic/FastAPI 校验错误翻译成一句通俗中文提示。"""
    messages: list[str] = []
    for error in exc.errors():
        field = _field_name(tuple(error.get("loc", ())))
        err_type = str(error.get("type", ""))
        ctx = error.get("ctx") or {}
        if err_type == "greater_than_equal":
            messages.append(f"{field} 不能小于 {ctx.get('ge')}")
        elif err_type == "less_than_equal":
            messages.append(f"{field} 不能大于 {ctx.get('le')}")
        elif err_type == "greater_than":
            messages.append(f"{field} 必须大于 {ctx.get('gt')}")
        elif err_type == "less_than":
            messages.append(f"{field} 必须小于 {ctx.get('lt')}")
        elif err_type == "missing":
            messages.append(f"缺少必填参数 {field}")
        elif err_type in ("int_parsing", "int_type"):
            messages.append(f"{field} 必须是整数")
        elif err_type in ("float_parsing", "float_type"):
            messages.append(f"{field} 必须是数字")
        elif err_type in ("bool_parsing", "bool_type"):
            messages.append(f"{field} 必须是布尔值")
        elif err_type in ("string_type", "str_type"):
            messages.append(f"{field} 必须是文本")
        elif err_type in ("literal_error", "enum"):
            messages.append(f"{field} 取值不在允许范围内")
        elif err_type == "string_pattern_mismatch":
            messages.append(f"{field} 格式不正确（示例：#0ea5e9）")
        elif err_type == "string_too_short":
            messages.append(f"{field} 不能为空")
        elif err_type == "json_invalid":
            messages.append("请求体不是合法的 JSON")
        else:
            messages.append(f"{field} 格式不正确")
    # 去重但保持顺序
    unique = list(dict.fromkeys(messages)) or ["请求参数校验未通过"]
    return "参数校验未通过：" + "；".join(unique)


async def _validation_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    """全局接管 422，返回中文 `detail`。"""
    return JSONResponse(status_code=422, content={"detail": _zh_validation_message(exc)})


async def _unhandled_handler(request: Request, exc: Exception) -> JSONResponse:
    """兜底 500：记录堆栈给开发者，但只向用户展示中文提示。"""
    logger.exception("未捕获异常：%s %s", request.method, request.url.path)
    return JSONResponse(status_code=500, content={"detail": "服务器处理请求时出现异常，请稍后重试。"})


# --------------------------------------------------------------------------------------
# 二、静态资源
# --------------------------------------------------------------------------------------

def _resolve_within(base: Path, rel_path: str) -> Path | None:
    """在基准目录内安全解析相对路径，越界（路径穿越）返回 None。"""
    try:
        base_resolved = base.resolve()
        target = (base / rel_path).resolve()
    except OSError:
        return None
    if target == base_resolved or base_resolved in target.parents:
        return target
    return None


def _file_response(path: Path) -> FileResponse:
    """按扩展名返回文件响应（补齐 Windows 缺失的 MIME 映射）。"""
    return FileResponse(path, media_type=_MEDIA_TYPES.get(path.suffix.lower()))


def _make_app() -> FastAPI:
    """创建并配置 FastAPI 应用实例。"""
    brand_info = brand.get_brand()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        """启动时确保数据库与上传目录就绪；失败不阻塞服务（健康探活会如实上报）。"""
        try:
            db_manager.init_db()
        except Exception as exc:  # pragma: no cover - 磁盘异常兜底
            logger.error("数据库初始化失败：%s", exc)
        try:
            (db_manager.get_data_dir() / "uploads").mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            logger.warning("上传目录创建失败：%s", exc)
        try:
            # Phase 3 · T3.3a：用户 MOD 运行时目录（`data/plugins`）幂等就绪
            (db_manager.get_data_dir() / "plugins").mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            logger.warning("插件目录创建失败：%s", exc)
        yield

    app = FastAPI(
        title=f"{brand_info['code_name']} Backend",
        version=brand_info["version"],
        description="AI Study Core 本地后端：专注统计、学习日历、设置与大模型连接。",
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=DEV_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.add_exception_handler(RequestValidationError, _validation_handler)
    app.add_exception_handler(Exception, _unhandled_handler)

    for module in (
        meta,
        home,
        calendar,
        focus,
        settings,
        llm,
        data,
        goals,
        tasks,
        reflections,
        skills,
        plugins,
        resources,
        ai,
        asr,
    ):
        app.include_router(module.router)
    # 学习舱笔记走独立前缀 `/api/notes`，与 `/api/resources` 同属一个路由模块
    app.include_router(resources.notes_router)

    # `/assets/*`：四时段插画等内置视觉资产；同时兼容 Vite 构建产物 `frontend/dist/assets`
    @app.get("/assets/{asset_path:path}", include_in_schema=False)
    def serve_asset(asset_path: str) -> FileResponse:
        """按优先级查找内置资产与前端构建资产，找不到返回中文 404。"""
        for base in (ASSETS_DIR, DIST_DIR / "assets"):
            target = _resolve_within(base, asset_path)
            if target is not None and target.is_file():
                return _file_response(target)
        raise HTTPException(status_code=404, detail="资源不存在。")

    # `/uploads/*`：动态读取当前数据目录的 uploads（保障测试环境 AI_STUDY_DATA_DIR 100% 隔离）
    @app.get("/uploads/{file_path:path}", include_in_schema=False)
    def serve_upload(file_path: str) -> FileResponse:
        """安全读取用户上传文件（防路径穿越并补齐 .webp 等 MIME 映射），不存在返回中文 404。"""
        uploads_dir = db_manager.get_data_dir() / "uploads"
        target = _resolve_within(uploads_dir, file_path)
        if target is None or not target.is_file():
            raise HTTPException(status_code=404, detail="上传文件不存在。")
        return _file_response(target)

    if DIST_INDEX.is_file():
        @app.get("/{full_path:path}", include_in_schema=False)
        def spa_fallback(full_path: str) -> FileResponse:
            """生产态 SPA 回退：命中真实文件则返回，否则回退 index.html。"""
            if full_path.startswith(RESERVED_PREFIXES):
                raise HTTPException(status_code=404, detail="资源不存在。")
            target = _resolve_within(DIST_DIR, full_path) if full_path else None
            if target is not None and target.is_file():
                return _file_response(target)
            return _file_response(DIST_INDEX)
    else:
        @app.get("/", include_in_schema=False)
        def dev_root() -> dict:
            """开发态根路径提示（前端由 Vite 5173 提供，后端仅暴露 API）。"""
            return {
                "app": brand_info["display_name"],
                "version": brand_info["version"],
                "docs": "/api/docs",
                "message": "后端已就绪，前端开发请访问 http://localhost:5173",
            }

    return app


app = _make_app()


def create_app() -> FastAPI:
    """供测试或桌面壳按需创建独立应用实例。"""
    return _make_app()
