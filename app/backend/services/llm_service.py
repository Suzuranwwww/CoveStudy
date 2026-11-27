"""大模型连接服务：配置解析、四态健康灯与强制超时的连通性测试。

红线：
* `T-10`：绝不硬编码密钥；所有外网请求强制 `timeout=15.0`，异常一律中文降级；
* 无论成功失败都写入 `llm_call_log`，供侧边栏健康灯判断；
* 测试接口永不抛 500 —— 失败通过 `ok=false` + 中文 `message` 返回。
"""

from __future__ import annotations

import logging
import time
from typing import Any

from ..core import db_manager
from ..schemas import LlmTestIn
from . import settings_service

logger = logging.getLogger("ai_study.llm")

LLM_TIMEOUT_SECONDS = 15.0
TEST_PROMPT = "ping"
TEST_MAX_TOKENS = 8

try:  # openai 为可选依赖：缺失时仅影响大模型功能，核心学习功能照常可用
    from openai import OpenAI  # type: ignore
except Exception:  # pragma: no cover - 极端环境兜底
    OpenAI = None  # type: ignore[assignment]

# 无需密钥的本地渠道
_KEYLESS_PROVIDERS = ("ollama", "lmstudio", "lm-studio", "local")


# --------------------------------------------------------------------------------------
# 一、配置解析
# --------------------------------------------------------------------------------------

def _legacy_profile() -> dict[str, str] | None:
    """兼容旧版单配置键（`api_base_url` / `api_key` / `model_name`）。"""
    legacy = db_manager.get_legacy_api_config()
    if not legacy["api_base_url"] and not legacy["model_name"] and not legacy["api_key"]:
        return None
    return {
        "id": "__legacy__",
        "name": "旧版配置",
        "provider": "",
        "base_url": legacy["api_base_url"].strip(),
        "model": legacy["model_name"].strip(),
        "api_key": legacy["api_key"].strip(),
        "thinking_effort": "auto",
    }


def _find_profile(profile_id: str | None = None) -> dict[str, str] | None:
    """按 id 查找模型配置；未指定 id 时取激活配置，再无则回退旧版单配置。"""
    profiles = settings_service.get_llm_profiles_raw()
    target_id = (profile_id or "").strip()

    if target_id:
        for item in profiles:
            if item["id"] == target_id:
                return dict(item)
        return None

    active_id = settings_service.get_active_profile_id()
    if active_id:
        for item in profiles:
            if item["id"] == active_id:
                return dict(item)
        return None

    return _legacy_profile()


def is_configured(profile: dict[str, Any] | None) -> bool:
    """判断配置是否可直接调用：必须有 base_url 与 model，非本地渠道还必须有密钥。"""
    if not profile:
        return False
    if not str(profile.get("base_url") or "").strip():
        return False
    if not str(profile.get("model") or "").strip():
        return False
    provider = str(profile.get("provider") or "").strip().lower()
    if any(token in provider for token in _KEYLESS_PROVIDERS):
        return True
    return bool(str(profile.get("api_key") or "").strip())


def _apply_overrides(base: dict[str, str] | None, payload: LlmTestIn | None) -> dict[str, str] | None:
    """把测试请求里的临时覆盖字段叠加到基础配置上（空值不覆盖）。"""
    if payload is None:
        return base
    overrides = {
        field: str(getattr(payload, field)).strip()
        for field in ("base_url", "api_key", "model", "provider")
        if getattr(payload, field, None) is not None and str(getattr(payload, field)).strip()
    }
    if base is None and not overrides:
        return None
    result: dict[str, str] = dict(base) if base else {
        "id": "__adhoc__",
        "name": "临时测试配置",
        "provider": "",
        "base_url": "",
        "model": "",
        "api_key": "",
        "thinking_effort": "auto",
    }
    result.update(overrides)
    return result


def resolve_active_profile() -> dict[str, str] | None:
    """解析当前激活且可用的模型配置（支持本地免密钥渠道）；未配置完整时返回 None。"""
    profile = _find_profile()
    if not is_configured(profile) or profile is None:
        return None
    return {
        "id": str(profile.get("id") or ""),
        "name": str(profile.get("name") or ""),
        "provider": str(profile.get("provider") or ""),
        "base_url": str(profile.get("base_url") or "").strip(),
        "model": str(profile.get("model") or "").strip(),
        "api_key": str(profile.get("api_key") or "").strip(),
        "thinking_effort": settings_service.normalize_thinking_effort(profile.get("thinking_effort")),
    }


def resolve_test_profile(payload: LlmTestIn | None = None) -> dict[str, str] | None:
    """解析本次测试要使用的配置：指定 profile > 激活配置 > 旧版配置，再叠加临时覆盖。"""
    base = _find_profile(payload.profile_id if payload else None)
    if payload is not None and payload.profile_id and base is None:
        return None
    return _apply_overrides(base, payload)


# --------------------------------------------------------------------------------------
# 二、健康灯
# --------------------------------------------------------------------------------------

def get_health() -> dict[str, Any]:
    """计算侧边栏四态健康灯：off（未配置）/ idle（未调用）/ on（最近成功）/ bad（最近失败）。"""
    profile = _find_profile()
    configured = is_configured(profile)
    last = db_manager.get_last_llm_call()

    if not configured:
        status = "off"
    elif last is None:
        status = "idle"
    elif last["ok"]:
        status = "on"
    else:
        status = "bad"

    return {
        "status": status,
        "configured": configured,
        "active_profile_name": (profile or {}).get("name", "") if configured else "",
        "active_model": (profile or {}).get("model", "") if configured else "",
        "last_ok": last["ok"] if last else None,
        "last_ts": last["ts"] if last else None,
        "last_latency_ms": last["latency_ms"] if last else None,
        "last_error_code": last["error_code"] if last else "",
        "last_model": last["model"] if last else "",
    }


# --------------------------------------------------------------------------------------
# 三、连通性测试
# --------------------------------------------------------------------------------------

def _ping(client: Any, model: str) -> Any:
    """发起一次最小对话请求并返回原始响应（独立函数便于单元测试替换，测试中绝不真实联网）。"""
    return client.chat.completions.create(
        model=model,
        messages=[{"role": "user", "content": TEST_PROMPT}],
        max_tokens=TEST_MAX_TOKENS,
        temperature=0,
        timeout=LLM_TIMEOUT_SECONDS,
    )


def _extract_ping_usage(response: Any) -> tuple[int, int, int]:
    """从测速响应中安全提取 `(prompt_tokens, completion_tokens, total_tokens)`。"""
    if response is None:
        return 0, 0, 0
    usage = response.get("usage") if isinstance(response, dict) else getattr(response, "usage", None)
    if usage is None:
        return 0, 0, 0

    def _to_nonneg_int(val: Any) -> int:
        try:
            return max(int(val), 0)
        except (TypeError, ValueError):
            return 0

    read = (lambda k: usage.get(k)) if isinstance(usage, dict) else (lambda k: getattr(usage, k, None))
    prompt = _to_nonneg_int(read("prompt_tokens"))
    completion = _to_nonneg_int(read("completion_tokens"))
    total = _to_nonneg_int(read("total_tokens"))
    if total == 0 and (prompt > 0 or completion > 0):
        total = prompt + completion
    return prompt, completion, total


def classify_error(exc: BaseException) -> str:
    """把底层异常归类为稳定的错误码（供健康灯与 `/api/ai/*` 服务共同消费）。"""
    name = type(exc).__name__.lower()
    if "timeout" in name:
        return "timeout"
    if "authentication" in name or "permission" in name or "unauthorized" in name:
        return "auth"
    if "ratelimit" in name or "rate_limit" in name:
        return "rate_limit"
    if "notfound" in name or "not_found" in name:
        return "not_found"
    if "badrequest" in name or "unprocessable" in name or "invalid" in name:
        return "bad_request"
    if "connection" in name or "network" in name or "ssl" in name or "dns" in name:
        return "network"
    if "internalserver" in name or "server" in name:
        return "server_error"
    return "unknown"


# 保留私有别名，避免影响任何既有内部引用
_classify_error = classify_error


_ERROR_MESSAGES = {
    "timeout": "连接超时（15 秒），请检查网络或模型接口地址是否可访问。",
    "auth": "API Key 校验失败，请检查密钥是否填写正确、是否已过期。",
    "rate_limit": "请求过于频繁或账户额度不足，请稍后再试。",
    "not_found": "接口地址或模型名称不存在，请检查 base_url 与 model 是否匹配。",
    "bad_request": "服务端拒绝了请求，请检查模型名称与参数字段是否正确。",
    "network": "无法连接到模型服务，请检查网络连接与 base_url。",
    "server_error": "模型服务端内部异常，请稍后重试。",
    "unknown": "调用失败，请检查接口地址、密钥与模型名称后重试。",
    "not_configured": "尚未配置可用的模型，请先在设置中填写接口地址、模型名称与 API Key。",
    "missing_base_url": "缺少接口地址（base_url），请先填写后再测试。",
    "missing_model": "缺少模型名称（model），请先填写后再测试。",
    "missing_api_key": "该渠道需要 API Key，请先填写密钥后再测试。",
    "sdk_missing": "当前环境缺少 openai 依赖，暂时无法测试大模型连接。",
    "invalid_url": "接口地址格式不正确，必须以 http:// 或 https:// 开头。",
}


def _message_for(code: str) -> str:
    """取错误码对应的通俗中文提示。"""
    return _ERROR_MESSAGES.get(code, _ERROR_MESSAGES["unknown"])


def _safe_log(
    model: str,
    latency_ms: int,
    ok: bool,
    error_code: str,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
) -> None:
    """写心跳与真实 Token 消耗日志；日志失败也不能影响接口返回。"""
    try:
        db_manager.log_llm_call(
            feature="llm_test",
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=ok,
            error_code=error_code,
        )
    except Exception as exc:  # pragma: no cover - 极端磁盘异常兜底
        logger.warning("写入模型调用日志失败：%s", exc)


def _fail(start: float, code: str, model: str = "") -> dict[str, Any]:
    """构造统一的失败响应，并写入心跳日志。"""
    latency_ms = int((time.perf_counter() - start) * 1000)
    _safe_log(model or "-", latency_ms, False, code)
    return {
        "ok": False,
        "latency_ms": latency_ms,
        "model": model,
        "message": _message_for(code),
        "error_code": code,
    }


def test_connection(payload: LlmTestIn | None = None) -> dict[str, Any]:
    """测试模型连通性：强制 15 秒超时、全异常捕获，失败也只返回中文提示。"""
    start = time.perf_counter()
    try:
        profile = resolve_test_profile(payload)
        if profile is None:
            return _fail(start, "not_configured")

        model = str(profile.get("model") or "").strip()
        base_url = str(profile.get("base_url") or "").strip()
        api_key = str(profile.get("api_key") or "").strip()

        if not base_url:
            return _fail(start, "missing_base_url", model)
        if not base_url.lower().startswith(("http://", "https://")):
            return _fail(start, "invalid_url", model)
        if not model:
            return _fail(start, "missing_model", model)
        if not is_configured(profile) and not api_key:
            return _fail(start, "missing_api_key", model)
        if OpenAI is None:
            return _fail(start, "sdk_missing", model)

        client = OpenAI(
            api_key=api_key or "local-no-key",
            base_url=base_url,
            timeout=LLM_TIMEOUT_SECONDS,
            max_retries=0,
        )
        response = _ping(client, model)
        prompt_tokens, completion_tokens, total_tokens = _extract_ping_usage(response)

        latency_ms = int((time.perf_counter() - start) * 1000)
        _safe_log(
            model,
            latency_ms,
            True,
            "",
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
        )
        token_hint = f" · 消耗 {total_tokens} Token" if total_tokens > 0 else ""
        return {
            "ok": True,
            "latency_ms": latency_ms,
            "model": model,
            "message": f"连接成功，模型响应正常（耗时 {latency_ms}ms{token_hint}）",
            "error_code": "",
        }
    except Exception as exc:  # 任何异常都降级为中文提示，绝不 500
        code = _classify_error(exc)
        logger.warning("模型连通性测试失败（%s）：%s", code, exc)
        model = ""
        try:
            model = str((resolve_test_profile(payload) or {}).get("model") or "")
        except Exception:
            model = ""
        return _fail(start, code, model)
