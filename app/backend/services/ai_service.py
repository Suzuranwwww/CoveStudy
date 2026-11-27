"""Phase 2 低 Token AI 引擎服务（`/api/ai/*` 核心实现）。

职责：
1. 复用 `llm_service.resolve_active_profile()` 解析激活模型（兼容云端与本地免密钥 Ollama / LM Studio）；
2. 严守工程红线 `T-10`：强制 `timeout=30.0`、`max_retries=0`、全异常中文降级，每次真实调用无论成败均写入
   `llm_call_log`（含真实 Token 与耗时）以即时驱动侧边栏四态健康灯；
3. 提供统一容错 JSON 提取器 `_extract_json_object()`、按端点严格 `max_tokens` 封顶、伴学上下文硬裁剪与
   周报 Python 侧 0 Token 聚合，在保证高质量回复的同时把 Token 消耗压到最低。
"""

from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Callable
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..core import db_manager
from ..schemas import (
    AiCabinAskIn,
    AiCabinSummarizeChunkIn,
    AiCabinSummarizeFullIn,
    AiChatIn,
    AiFeynmanEvaluateIn,
    AiFeynmanProbeIn,
    AiFlashcardsGenerateIn,
    AiLiveSummarizeIn,
    AiPlanBreakdownIn,
    AiSkillCondenseIn,
    AiSkillGenerateIn,
    AiWeeklyReviewIn,
)
from . import (
    goal_service,
    live_asr_service,
    llm_service,
    reflection_service,
    resource_service,
    skill_service,
    study_common,
)

logger = logging.getLogger("ai_study.ai")

AI_TIMEOUT_SECONDS = 30.0
AI_REASONING_TIMEOUT_SECONDS = 60.0

# 已知默认开启内部思考（reasoning_content 共享 max_tokens 上限）的模型标识片段
_REASONING_MODEL_MARKERS: tuple[str, ...] = (
    "reasoner",
    "deepseek-r1",
    "deepseek-flash",
    "deepseek-v4",
    "qwq",
    "thinking",
    "o1",
    "o3",
    "o4",
)

NOT_CONFIGURED_DETAIL = "请先在「偏好设置 → 大模型连接」中配置并启用模型，离线核心功能仍可正常使用"
INVALID_JSON_DETAIL = "模型返回格式暂时无法解析，请重试或切换更稳定的模型"
EMPTY_RESPONSE_DETAIL = "模型返回内容为空，请重试或切换更稳定的模型。"
UNBOUND_CHAT_CONTEXT = "通用伴学模式 · 未绑定特定目标"
VISION_UNSUPPORTED_DETAIL = (
    "当前所选模型暂不支持看图，请前往「偏好设置 → 大模型连接」切换支持视觉的模型"
    "（如 DeepSeek Vision / Qwen-VL / Gemini / GPT-4o），或关闭“附带画面”改用纯文本模式。"
)

# 各端点严格控费封顶（严禁随意调大）
FEATURE_MAX_TOKENS: dict[str, int] = {
    "plan_breakdown": 900,
    "feynman_probe": 400,
    "feynman_evaluate": 600,
    "chat": 800,
    "weekly_review": 700,
    "skill_generate": 900,
    "skill_condense": 900,
    "cabin_ask": 800,
    "cabin_summary_chunk": 500,
    "cabin_summary_full": 1200,
    "cabin_summary_transcript": 2200,
    # T3.3c 结构化拆卡：一次最多 30 张原子短卡，1800 足够且严守控费
    "flashcards_generate": 1800,
}

# Phase 3 · T3.1d：五档思考强度 → 自适应额度/超时（防思考截空）
THINKING_EFFORTS: tuple[str, ...] = ("auto", "none", "low", "high", "max")
EFFORT_TIMEOUTS: dict[str, float] = {"none": 30.0, "low": 60.0, "high": 90.0, "max": 120.0}
EFFORT_LABELS: dict[str, str] = {
    "auto": "智能",
    "none": "极速关闭",
    "low": "轻度",
    "high": "深度",
    "max": "极致",
}
_DEEPSEEK_HOST = "api.deepseek.com"

# 上下文硬性裁剪阈值
CHAT_MAX_HISTORY_ITEMS = 6
CHAT_MAX_HISTORY_CHARS = 600
CHAT_MAX_CARDS = 3
CHAT_MAX_CARD_CHARS = 120
WEEKLY_MAX_REFLECTIONS = 10
WEEKLY_MAX_REFLECTION_CHARS = 80
WEEKLY_MAX_GOALS_IN_PROMPT = 8

# Phase 3 学习舱低 Token 多模态视觉助教与全篇总结硬控阈值
CABIN_MAX_HISTORY_ITEMS = 4
CABIN_MAX_HISTORY_CHARS = 500
CABIN_MAX_EXTRA_CONTEXT_CHARS = 1200
CABIN_MAX_HANDOUT_TEXT_CHARS = 1000
CABIN_MAX_IMAGE_DATA_URL_CHARS = 1_500_000
CABIN_MAX_STORYBOARD_CELLS = 12
CABIN_SUMMARY_CHUNK_SUBTITLE_MAX = 1200
CABIN_SUMMARY_SINGLE_SUBTITLE_MAX = 2500
CABIN_SUMMARY_MAX_CHUNKS = 6
CABIN_SUMMARY_CHUNK_ITEM_MAX = 1200
# T3.1d 精准听课全篇复盘：全片逐字稿硬上限（均匀采样保首中尾全覆盖）+ 最多 2 张 2×2 高清板书校准图
CABIN_TRANSCRIPT_SUBTITLE_MAX = 14000
CABIN_TRANSCRIPT_SEGMENT_MAX = 800
CABIN_TRANSCRIPT_MAX_IMAGES = 2
_CABIN_ALLOWED_IMAGE_PREFIXES = (
    "data:image/jpeg;base64,",
    "data:image/png;base64,",
    "data:image/webp;base64,",
)

# 目标级 Skill 注入与通道 ③ 草案控费阈值
SKILL_INJECT_MAX_CHARS = 1800
SKILL_DRAFT_NAME_MAX = 60
SKILL_DRAFT_DESC_MAX = 200
SKILL_DRAFT_INSTRUCTIONS_MAX = 1500
SKILL_CONDENSE_INPUT_MAX = 20000

# V2.1 · T4.1a Skill 2.0 完整技能包：主纲注入上限、双轨按需翻书与工具回调阈值
BUNDLE_ROOT_INJECT_MAX_CHARS = 8000  # 完整包主纲 SKILL.md 注入上限
BUNDLE_REF_CATALOG_MAX_ITEMS = 40  # 注入给模型的参考文件清单条数上限
CHAT_REF_PRELOAD_MAX_CHARS = 14000  # 轨道 A：chat 预加载参考正文总预算
SKILL_REF_PRELOAD_MAX_CHARS = 6000  # 轨道 A：其余端点预加载参考正文总预算
SKILL_REF_TOOL_MAX_CHARS = 12000  # 轨道 B：单次工具返回正文上限
SKILL_REF_PICK_LIMIT = 2  # 轨道 A：最多注入的参考文档份数
BUNDLE_CHAT_MAX_HISTORY_ITEMS = 8  # 完整包伴学历史窗口（条）
BUNDLE_CHAT_MAX_HISTORY_CHARS = 1800  # 完整包伴学单条历史上限
BUNDLE_CHAT_MAX_MESSAGE_CHARS = 4000  # 完整包伴学当前提问上限
BUNDLE_CHAT_MAX_TOKENS = 2200  # 完整包伴学输出额度
CHAT_TOOL_MAX_ROUNDS = 2  # 轨道 B：最多自动工具回调轮次
READ_SKILL_REFERENCE_TOOL = "read_skill_reference"
_REF_MATCH_QUERY_MAX_CHARS = 400
_REF_MAX_QUERY_HISTORY_LINES = 2
_REF_CJK_GRAM_RE = re.compile(r"[\u4e00-\u9fff]+")

# 数值钳位边界
PLAN_MIN_EST_MINS = 5
PLAN_MAX_EST_MINS = 240
PLAN_MIN_DAY_OFFSET = 0
PLAN_MAX_DAY_OFFSET = 90
PLAN_MAX_TASKS = 10
FEYNMAN_MAX_QUESTIONS = 2
WEEKLY_MAX_TIPS_PER_SECTION = 4

try:  # openai 为可选依赖：缺失时仅影响 AI 增压器，离线核心学习功能照常可用
    from openai import OpenAI  # type: ignore
except Exception:  # pragma: no cover - 极端环境兜底
    OpenAI = None  # type: ignore[assignment]

_THINK_TAG_RE = re.compile(r"<think>.*?</think>", re.IGNORECASE | re.DOTALL)
_CODE_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.IGNORECASE | re.DOTALL)

# 按错误码映射为通俗中文提示与 HTTP 状态码（绝不向外暴露 500 堆栈）
_ERROR_HTTP_MAP: dict[str, tuple[int, str]] = {
    "timeout": (504, "大模型响应超时，请稍后重试或切换响应更快的模型。"),
    "auth": (502, "模型 API Key 校验失败，请前往「偏好设置 → 大模型连接」检查密钥是否正确或已过期。"),
    "rate_limit": (429, "模型请求过于频繁或账户额度不足，请稍后再试。"),
    "not_found": (502, "模型名称或接口地址不存在，请检查 base_url 与 model 配置是否匹配。"),
    "bad_request": (502, "模型服务端拒绝了本次请求，请检查模型配置后重试。"),
    "network": (502, "无法连接到大模型服务，请检查网络或本地模型服务是否已启动，离线核心功能不受影响。"),
    "server_error": (502, "大模型服务端暂时繁忙或异常，请稍后重试。"),
    "unknown": (502, "AI 调用暂时失败，请检查模型连接设置后重试，离线核心功能仍可正常使用。"),
}


class AiServiceError(Exception):
    """AI 服务业务异常：携带明确的 HTTP 状态码与通俗中文提示。"""

    def __init__(self, status_code: int, detail: str, error_code: str = "") -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.error_code = error_code


# --------------------------------------------------------------------------------------
# 一、文本清洗、容错 JSON 提取与统一模型调用包装器
# --------------------------------------------------------------------------------------

def _truncate(text: str, max_chars: int) -> str:
    """按字符数硬截断并压缩多余空白，保证返回值长度严格 <= max_chars。"""
    cleaned = re.sub(r"\s+", " ", str(text or "")).strip()
    if max_chars <= 0:
        return ""
    if len(cleaned) <= max_chars:
        return cleaned
    if max_chars == 1:
        return cleaned[:1]
    return cleaned[: max_chars - 1] + "…"


def _clean_multiline(text: str, max_chars: int) -> str:
    """保留换行结构的轻量截断，适合认知卡与对话正文。"""
    cleaned = str(text or "").strip()
    if len(cleaned) <= max_chars:
        return cleaned
    if max_chars <= 1:
        return cleaned[:max_chars]
    return cleaned[: max_chars - 1] + "…"


def _safe_int(value: Any, default: int) -> int:
    """把模型输出的松散数值（如 `'30'` / `30.0`）安全转为整数。"""
    if isinstance(value, bool):
        return default
    try:
        return int(round(float(str(value).strip())))
    except (TypeError, ValueError):
        return default


def _clamp(value: int, low: int, high: int) -> int:
    """把整数钳位在 `[low, high]` 区间内。"""
    return min(max(value, low), high)


def _extract_json_object(raw_text: str) -> dict[str, Any] | None:
    """容错 JSON 对象提取器：兼容纯 JSON、Markdown 代码块、推理标签及首尾说明文字。"""
    if not raw_text:
        return None
    cleaned = _THINK_TAG_RE.sub("", str(raw_text)).strip()
    if not cleaned:
        return None

    # 1. 直接解析纯 JSON
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    # 2. 提取 ```json ... ``` 或 ``` ... ``` 代码块
    for block in _CODE_FENCE_RE.findall(cleaned):
        candidate = block.strip()
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue

    # 3. 逐个 `{` 位置尝试标准 JSONDecoder.raw_decode，兼容首尾带说明文字与嵌套花括号
    decoder = json.JSONDecoder()
    pos = 0
    while True:
        idx = cleaned.find("{", pos)
        if idx == -1:
            break
        try:
            parsed, _ = decoder.raw_decode(cleaned, idx)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
        pos = idx + 1

    return None


def _read_attr(obj: Any, key: str, default: Any = None) -> Any:
    """同时兼容 OpenAI SDK 对象属性访问与字典访问。"""
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _first_message(response: Any) -> Any:
    """取出首条候选结果的消息对象（兼容属性 / 字典访问）。"""
    choices = _read_attr(response, "choices") or []
    if not choices:
        return None
    return _read_attr(choices[0], "message")


def _extract_message_text(response: Any) -> str:
    """从补全响应中安全提取文本正文（兼容字符串与分块内容列表）。"""
    message = _first_message(response)
    if message is None:
        return ""
    content = _read_attr(message, "content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            text = _read_attr(item, "text", "")
            if text:
                parts.append(str(text))
        return "\n".join(parts).strip()
    return ""


def _extract_reasoning_text(response: Any) -> str:
    """提取推理模型可能返回的 `reasoning_content` / `reasoning`（用于诊断思考耗尽上限）。"""
    choices = _read_attr(response, "choices") or []
    if not choices:
        return ""
    message = _read_attr(choices[0], "message")
    if message is None:
        return ""
    for field in ("reasoning_content", "reasoning"):
        val = _read_attr(message, field)
        if isinstance(val, str) and val.strip():
            return val.strip()
    extra = _read_attr(message, "model_extra")
    if isinstance(extra, dict):
        for field in ("reasoning_content", "reasoning"):
            val = extra.get(field)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _extract_finish_reason(response: Any) -> str:
    """提取首条候选结果的 `finish_reason`（如 `stop` / `length`）。"""
    choices = _read_attr(response, "choices") or []
    if not choices:
        return ""
    return str(_read_attr(choices[0], "finish_reason", "") or "").strip().lower()


def _is_reasoning_model(model: str) -> bool:
    """判断模型是否默认开启内部思考（思考链与最终正文共享 `max_tokens`）。"""
    lowered = str(model or "").strip().lower()
    if not lowered:
        return False
    return any(marker in lowered for marker in _REASONING_MODEL_MARKERS)


def _normalize_effort(value: Any) -> str:
    """把任意入参规范化为五档之一；空值 / 非法值回落 `"auto"`。"""
    text = str(value or "").strip().lower()
    return text if text in THINKING_EFFORTS else "auto"


def _is_deepseek_endpoint(base_url: str) -> bool:
    """判断是否 DeepSeek 官方端点（严格比对主机名 `api.deepseek.com`）。"""
    try:
        host = urlparse(str(base_url or "").strip()).hostname or ""
    except ValueError:  # pragma: no cover - 非法 URL 由更上层拦截
        return False
    return host.lower() == _DEEPSEEK_HOST


def _resolve_effective_effort(
    *,
    feature: str,
    requested: Any,
    profile_effort: Any,
    has_active_skill: bool,
) -> tuple[str, bool]:
    """解析本次调用有效思考档位，返回 `(effort, 是否由用户显式指定)`。

    优先级：请求显式非 auto > 模型全局默认非 auto > 系统 auto 智能策略
    （分段提炼 none；全篇复盘有 Skill high / 无 Skill low；视觉助教 low；其余保持 auto 不干预）。
    """
    req = _normalize_effort(requested)
    if req != "auto":
        return req, True
    saved = _normalize_effort(profile_effort)
    if saved != "auto":
        return saved, True
    if feature == "cabin_summary_chunk":
        return "none", False
    if feature in ("cabin_summary_transcript", "cabin_summary_full"):
        return ("high" if has_active_skill else "low"), False
    if feature == "cabin_ask":
        return "low", False
    # T3.3c 拆卡：有激活 Skill 升档 high 保证学科专业度，否则 low（快速低费且 JSON 稳定）
    if feature == "flashcards_generate":
        return ("high" if has_active_skill else "low"), False
    return "auto", False


def _build_extra_body(effort: str, *, explicit: bool, base_url: str, model: str) -> dict[str, Any] | None:
    """按契约 3.3 节精确映射上游 `extra_body`；不需要控制档位时返回 None（零破坏其他厂商）。"""
    if effort in ("", "auto"):
        return None
    if _is_deepseek_endpoint(base_url):
        if effort == "none":
            return {"thinking": {"type": "disabled"}}
        return {"thinking": {"type": "enabled"}, "reasoning_effort": effort}
    # 非 DeepSeek 的思考型模型：仅在用户显式选择 low/high/max 时透传 reasoning_effort
    if explicit and effort in ("low", "high", "max") and _is_reasoning_model(model):
        return {"reasoning_effort": effort}
    return None


def _effort_limits(
    feature: str,
    effort: str,
    max_tokens_override: int | None = None,
) -> tuple[int, float]:
    """按有效思考档位动态放宽 `(max_tokens, timeout)`，防思考链吃光正文额度。"""
    base_max = max_tokens_override or FEATURE_MAX_TOKENS[feature]
    if effort == "none":
        return base_max, EFFORT_TIMEOUTS["none"]
    if effort == "low":
        return min(max(base_max * 2, 2000), 4096), EFFORT_TIMEOUTS["low"]
    if effort == "high":
        return min(max(base_max * 4, 4096), 6144), EFFORT_TIMEOUTS["high"]
    if effort == "max":
        return 8192, EFFORT_TIMEOUTS["max"]
    return base_max, EFFORT_TIMEOUTS["none"]


def _resolve_completion_limits(
    feature: str,
    model: str,
    max_tokens_override: int | None = None,
) -> tuple[int, float]:
    """按模型类型确定 `(max_tokens, timeout)`：非思考模型严守原封顶，推理模型自动给足思考余量。"""
    base_max = max_tokens_override or FEATURE_MAX_TOKENS[feature]
    if not _is_reasoning_model(model):
        return base_max, AI_TIMEOUT_SECONDS
    reasoning_max = min(max(base_max * 4, 2400), 4096)
    return reasoning_max, AI_REASONING_TIMEOUT_SECONDS


def _extract_usage(response: Any) -> tuple[int, int, int]:
    """提取真实 Token 消耗 `(prompt_tokens, completion_tokens, total_tokens)`。"""
    usage = _read_attr(response, "usage")
    if usage is None:
        return 0, 0, 0
    prompt = max(_safe_int(_read_attr(usage, "prompt_tokens"), 0), 0)
    completion = max(_safe_int(_read_attr(usage, "completion_tokens"), 0), 0)
    raw_total = _read_attr(usage, "total_tokens")
    total = max(_safe_int(raw_total, 0), 0) if raw_total is not None else (prompt + completion)
    if total == 0 and (prompt > 0 or completion > 0):
        total = prompt + completion
    return prompt, completion, total


def _safe_log(
    *,
    feature: str,
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    latency_ms: int,
    ok: bool,
    error_code: str,
) -> None:
    """写入 `llm_call_log` 心跳与 Token 统计；日志异常不阻断业务响应。"""
    try:
        db_manager.log_llm_call(
            feature=feature,
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=ok,
            error_code=error_code,
        )
    except Exception as exc:  # pragma: no cover - 极端磁盘异常兜底
        logger.warning("写入 AI 调用日志失败（%s）：%s", feature, exc)


def _require_active_profile() -> dict[str, str]:
    """校验当前已配置并启用有效大模型；未配置时直接抛 400（不污染调用错误日志）。"""
    profile = llm_service.resolve_active_profile()
    if profile is None:
        raise AiServiceError(400, NOT_CONFIGURED_DETAIL, "not_configured")
    base_url = profile["base_url"]
    if not base_url.lower().startswith(("http://", "https://")):
        raise AiServiceError(400, "模型接口地址格式不正确，必须以 http:// 或 https:// 开头。", "invalid_url")
    if OpenAI is None:
        raise AiServiceError(
            503,
            "当前环境缺少 openai 依赖，暂时无法使用 AI 功能，离线核心功能仍可正常使用。",
            "sdk_missing",
        )
    return profile


def _invoke_completion(
    client: Any,
    *,
    model: str,
    messages: list[dict[str, Any]],
    max_tokens: int,
    temperature: float,
    timeout: float = AI_TIMEOUT_SECONDS,
    extra_body: dict[str, Any] | None = None,
    tools: list[dict[str, Any]] | None = None,
) -> Any:
    """发起一次对话补全请求（支持纯文本与 OpenAI 兼容多模态消息；独立封装便于单测 Mock）。

    `extra_body` / `tools` 仅在非空时才拼进请求参数，确保旧单测的 6 参数 monkeypatch 100% 兼容。
    """
    kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": temperature,
        "timeout": timeout,
    }
    if extra_body:
        kwargs["extra_body"] = extra_body
    if tools:
        kwargs["tools"] = tools
        kwargs["tool_choice"] = "auto"
    return client.chat.completions.create(**kwargs)


def _is_extra_body_rejected(exc: BaseException) -> bool:
    """判断异常是否为上游拒绝 `extra_body`（400 / 422 / bad_request）。"""
    status = getattr(exc, "status_code", None)
    if status in (400, 422):
        return True
    return llm_service.classify_error(exc) == "bad_request"


def _execute_completion(
    *,
    feature: str,
    profile: dict[str, str],
    messages: list[dict[str, Any]],
    temperature: float,
    has_image: bool = False,
    extra_body: dict[str, Any] | None = None,
    effort: str = "auto",
    max_tokens_override: int | None = None,
) -> tuple[str, int, int, int, int]:
    """执行带超时与推理截断自恢复的模型调用，返回 `(raw_text, prompt_t, completion_t, total_t, latency_ms)`。"""
    model = profile["model"]
    base_url = str(profile.get("base_url") or "")
    if extra_body:
        max_tokens, timeout_secs = _effort_limits(feature, effort, max_tokens_override)
    else:
        max_tokens, timeout_secs = _resolve_completion_limits(feature, model, max_tokens_override)
    client = OpenAI(
        api_key=profile["api_key"] or "local-no-key",
        base_url=base_url,
        timeout=timeout_secs,
        max_retries=0,
    )

    def _call_once(call_max_tokens: int, call_timeout: float) -> tuple[Any, int]:
        t0 = time.perf_counter()
        call_kwargs: dict[str, Any] = {
            "client": client,
            "model": model,
            "messages": messages,
            "max_tokens": call_max_tokens,
            "temperature": temperature,
            "timeout": call_timeout,
        }
        if extra_body:
            call_kwargs["extra_body"] = extra_body
        try:
            try:
                resp = _invoke_completion(**call_kwargs)
            except Exception as exc:  # noqa: BLE001 - 仅捕获后判断是否需剥离 extra_body 重试
                if "extra_body" not in call_kwargs or not _is_extra_body_rejected(exc):
                    raise
                logger.info("上游拒绝 extra_body（feature=%s），剥离后静默重试 1 次", feature)
                call_kwargs.pop("extra_body", None)
                resp = _invoke_completion(**call_kwargs)
        except Exception as exc:
            elapsed = int((time.perf_counter() - t0) * 1000)
            code = llm_service.classify_error(exc)
            raw_status = getattr(exc, "status_code", None)
            is_vision_rejected = has_image and (code == "bad_request" or raw_status in (400, 422))
            log_code = "vision_unsupported" if is_vision_rejected else code
            logger.warning("AI 调用失败（feature=%s, code=%s）：%s", feature, log_code, exc)
            _safe_log(
                feature=feature,
                model=model,
                prompt_tokens=0,
                completion_tokens=0,
                latency_ms=elapsed,
                ok=False,
                error_code=log_code,
            )
            if is_vision_rejected:
                raise AiServiceError(400, VISION_UNSUPPORTED_DETAIL, "vision_unsupported") from exc
            status_code, detail = _ERROR_HTTP_MAP.get(code, _ERROR_HTTP_MAP["unknown"])
            raise AiServiceError(status_code, detail, code) from exc
        return resp, int((time.perf_counter() - t0) * 1000)

    response, latency_ms = _call_once(max_tokens, timeout_secs)
    prompt_tokens, completion_tokens, total_tokens = _extract_usage(response)
    raw_text = _extract_message_text(response)
    finish_reason = _extract_finish_reason(response)
    reasoning_text = _extract_reasoning_text(response)

    # 通用推理截断自恢复：部分思考型模型把全部 max_tokens 耗在 reasoning_content 导致正文为空，自动放宽额度重试 1 次
    if not raw_text and (finish_reason == "length" or bool(reasoning_text)):
        retry_max_tokens = min(max(max_tokens * 3, 4096), 8192)
        if retry_max_tokens > max_tokens:
            logger.info(
                "检测到思考阶段耗尽输出额度（feature=%s, model=%s, finish=%s, tokens=%d），放宽至 max_tokens=%d 自动重试 1 次",
                feature,
                model,
                finish_reason,
                completion_tokens,
                retry_max_tokens,
            )
            retry_resp, retry_latency = _call_once(retry_max_tokens, AI_REASONING_TIMEOUT_SECONDS)
            r_prompt, r_comp, r_total = _extract_usage(retry_resp)
            prompt_tokens += r_prompt
            completion_tokens += r_comp
            total_tokens += r_total
            latency_ms += retry_latency
            raw_text = _extract_message_text(retry_resp)
            finish_reason = _extract_finish_reason(retry_resp)
            reasoning_text = _extract_reasoning_text(retry_resp) or reasoning_text

    if not raw_text:
        is_reasoning_exhausted = finish_reason == "length" or bool(reasoning_text)
        err_code = "reasoning_truncated" if is_reasoning_exhausted else "empty_response"
        err_detail = (
            f"模型把本次输出额度全部用在了内部深度思考（已耗 {total_tokens} Token），未能吐出正文；请重试或换用响应更精炼的模型。"
            if is_reasoning_exhausted
            else EMPTY_RESPONSE_DETAIL
        )
        _safe_log(
            feature=feature,
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=False,
            error_code=err_code,
        )
        raise AiServiceError(502, err_detail, err_code)
    return raw_text, prompt_tokens, completion_tokens, total_tokens, latency_ms


def _call_text_llm(
    *,
    feature: str,
    profile: dict[str, str],
    messages: list[dict[str, Any]],
    temperature: float = 0.5,
    has_image: bool = False,
    extra_body: dict[str, Any] | None = None,
    effort: str = "auto",
    max_tokens_override: int | None = None,
) -> dict[str, Any]:
    """统一文本/多模态调用包装器：严格控费、自适应超时、自动记心跳与 Token。"""
    raw_text, prompt_tokens, completion_tokens, total_tokens, latency_ms = _execute_completion(
        feature=feature,
        profile=profile,
        messages=messages,
        temperature=temperature,
        has_image=has_image,
        extra_body=extra_body,
        effort=effort,
        max_tokens_override=max_tokens_override,
    )
    _safe_log(
        feature=feature,
        model=profile["model"],
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        latency_ms=latency_ms,
        ok=True,
        error_code="",
    )
    return {
        "text": raw_text,
        "latency_ms": latency_ms,
        "total_tokens": total_tokens,
    }


def _call_json_llm(
    *,
    feature: str,
    profile: dict[str, str],
    messages: list[dict[str, str]],
    parser: Callable[[dict[str, Any]], dict[str, Any]],
    temperature: float = 0.3,
) -> dict[str, Any]:
    """统一 JSON 调用包装器：提取并校验结构化字段，解析失败记 `invalid_json` 并返回 502。"""
    raw_text, prompt_tokens, completion_tokens, total_tokens, latency_ms = _execute_completion(
        feature=feature,
        profile=profile,
        messages=messages,
        temperature=temperature,
    )
    model = profile["model"]
    raw_obj = _extract_json_object(raw_text)
    if raw_obj is None:
        logger.warning("AI 返回无法解析为 JSON（feature=%s）", feature)
        _safe_log(
            feature=feature,
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=False,
            error_code="invalid_json",
        )
        raise AiServiceError(502, INVALID_JSON_DETAIL, "invalid_json")

    try:
        parsed_result = parser(raw_obj)
    except ValueError as exc:
        logger.warning("AI 返回 JSON 缺少核心字段（feature=%s）：%s", feature, exc)
        _safe_log(
            feature=feature,
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=False,
            error_code="invalid_json",
        )
        raise AiServiceError(502, INVALID_JSON_DETAIL, "invalid_json") from exc

    _safe_log(
        feature=feature,
        model=model,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        latency_ms=latency_ms,
        ok=True,
        error_code="",
    )
    return {
        **parsed_result,
        "latency_ms": latency_ms,
        "total_tokens": total_tokens,
    }


def _extract_string_list(raw: Any, *, max_items: int, max_item_chars: int = 240) -> list[str]:
    """把模型返回的字符串数组（或换行文本）清洗为去空、限长、限条数的列表。"""
    items: list[str] = []
    if isinstance(raw, list):
        candidates = raw
    elif isinstance(raw, str) and raw.strip():
        candidates = [line.lstrip("-•*0123456789.、 ") for line in raw.splitlines()]
    else:
        candidates = []

    for item in candidates:
        text = _truncate(str(item or ""), max_item_chars)
        if text:
            items.append(text)
        if len(items) >= max_items:
            break
    return items


def _resolve_goal_id(
    goal_id: int | None = None,
    *,
    task_id: int | None = None,
    reflection_id: int | None = None,
) -> int | None:
    """按 `goal_id -> task_id 所属目标 -> reflection_id 所属目标` 顺序反查有效目标 id。"""
    if goal_id is not None:
        return goal_id
    if task_id is not None:
        task = db_manager.get_task(task_id)
        if task is not None and task.get("goal_id") is not None:
            return int(task["goal_id"])
    if reflection_id is not None:
        ref = reflection_service.get_reflection(reflection_id)
        if ref is not None:
            if ref.get("goal_id") is not None:
                return int(ref["goal_id"])
            if ref.get("task_id") is not None:
                task = db_manager.get_task(int(ref["task_id"]))
                if task is not None and task.get("goal_id") is not None:
                    return int(task["goal_id"])
    return None


_SLASH_COMMAND_RE = re.compile(r"^/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$")
_REF_STOP_GRAMS = frozenset(
    {
        "这个",
        "那个",
        "什么",
        "怎么",
        "如何",
        "可以",
        "请问",
        "帮我",
        "一下",
        "我们",
        "你们",
        "他们",
        "现在",
        "还是",
        "就是",
        "但是",
        "然后",
        "因为",
        "所以",
        "如果",
        "已经",
        "一些",
        "有点",
        "应该",
    }
)


def _active_skills(goal_id: int | None) -> list[dict[str, Any]]:
    """取目标下激活态 Skill（最多 `MAX_ACTIVE_SKILLS_PER_GOAL` 条），已附带完整包透明字段。"""
    if goal_id is None:
        return []
    try:
        bindings = skill_service.list_goal_skills(goal_id)
    except LookupError:
        return []

    active: list[dict[str, Any]] = []
    for item in bindings:
        if not item.get("enabled"):
            continue
        skill = item.get("skill")
        if not isinstance(skill, dict):
            continue
        if not skill.get("is_bundle") and not str(skill.get("instructions") or "").strip():
            continue
        active.append(skill)
        if len(active) >= db_manager.MAX_ACTIVE_SKILLS_PER_GOAL:
            break
    return active


def _load_bundle_package(skill: dict[str, Any]) -> dict[str, Any] | None:
    """读取激活完整包的主纲与文件索引；非完整包、目录缺失或清单损坏时静默回落 None。"""
    if not skill.get("is_bundle"):
        return None
    try:
        return skill_service.load_skill_package_index(int(skill.get("id") or 0))
    except (LookupError, ValueError, OSError):
        return None


def _reference_query_features(query_text: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """把用户文本切成中文 2~3 字组合与英文/数字词，作为参考文档路由打分特征。"""
    text = str(query_text or "")[:_REF_MATCH_QUERY_MAX_CHARS].lower()
    grams: set[str] = set()
    for size in (2, 3):
        for index in range(max(len(text) - size + 1, 0)):
            gram = text[index : index + size]
            if not _REF_CJK_GRAM_RE.fullmatch(gram):
                continue
            if size == 2 and gram in _REF_STOP_GRAMS:
                continue
            grams.add(gram)
    words = set(re.findall(r"[a-z0-9_]{2,}", text))
    return tuple(sorted(grams)), tuple(sorted(words))


def _score_reference(
    reference: dict[str, Any],
    grams: tuple[str, ...],
    words: tuple[str, ...],
    preferred: set[str],
) -> int:
    """单份参考文档相关度打分：命中命令必读 → 路由 hint → 标题 → 文件名 → 关键词。"""
    path = str(reference.get("path") or "").lower()
    # 只用文件名主干参与匹配，避免 `references/` 公共目录名带来的假命中
    stem = Path(path).stem
    title = str(reference.get("title") or "").lower()
    hint = str(reference.get("hint") or "").lower()
    score = 12 if path in preferred else 0
    for word in words:
        if word in hint:
            score += 3
        if word in title:
            score += 2
        if word in stem:
            score += 2
    hits = 0
    for gram in grams:
        if gram in hint:
            hits += 2
        elif gram in title or gram in stem:
            hits += 1
        if hits >= 6:
            break
    return score + hits


def _pick_references(
    package: dict[str, Any],
    grams: tuple[str, ...],
    words: tuple[str, ...],
    preferred: set[str],
    limit: int = SKILL_REF_PICK_LIMIT,
) -> list[dict[str, Any]]:
    """按得分挑选 Top 1~2 份参考文档；未命中任何具体子模块时返回空列表（0 浪费 Token）。"""
    scored: list[tuple[int, str, dict[str, Any]]] = []
    for reference in package.get("references") or []:
        score = _score_reference(reference, grams, words, preferred)
        if score > 0:
            scored.append((score, str(reference.get("path") or ""), reference))
    if not scored:
        return []
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [item[2] for item in scored[: max(limit, 1)]]


def _build_skill_injection(
    goal_id: int | None,
    *,
    query_text: str = "",
    history_lines: list[str] | None = None,
    active_command: str | None = None,
    command_args: str = "",
    max_ref_chars: int = SKILL_REF_PRELOAD_MAX_CHARS,
) -> dict[str, Any]:
    """构建目标专属 Skill 注入块（含完整包主纲、参考目录、斜杠命令与轨道 A 预加载）。

    返回值同时携带本次预加载的参考路径、命中的命令与展开后的用户意图，
    供 `chat()` 做透明回传与轨道 B 工具回调，其他端点只需消费 `block` / `names`。
    """
    result: dict[str, Any] = {
        "block": "",
        "names": [],
        "bundle_skills": [],
        "used_references": [],
        "active_command": "",
        "expanded_message": "",
        "has_bundle": False,
    }
    active = _active_skills(goal_id)
    if not active:
        return result

    packages = {int(skill.get("id") or 0): _load_bundle_package(skill) for skill in active}

    # 斜杠命令：命中当前目标激活完整包声明的命令时展开模板并锁定必读参考
    command_name = str(active_command or "").strip().lstrip("/")
    command_owner: int | None = None
    preferred_refs: list[str] = []
    expanded_message = ""
    if command_name:
        for skill in active:
            skill_id = int(skill.get("id") or 0)
            package = packages.get(skill_id)
            if not package:
                continue
            for command in package.get("commands") or []:
                if str(command.get("name") or "") != command_name:
                    continue
                command_owner = skill_id
                preferred_refs = [str(item) for item in command.get("preferred_references") or []]
                template = str(command.get("template") or "").strip()
                arguments = str(command_args or "").strip()
                fill = arguments or "（用户未附具体参数，请按命令规范引导启动）"
                if template and "$ARGUMENTS" in template:
                    expanded_message = template.replace("$ARGUMENTS", fill)
                elif template:
                    expanded_message = template + (f"\n\n用户补充：{arguments}" if arguments else "")
                break
            if command_owner is not None:
                break

    grams, words = _reference_query_features(
        " ".join([str(query_text or "")] + list(history_lines or []))
    )

    lines = [
        "【当前目标专属 Skill 指令（专 Skill 专办）】",
        "严禁违背学习辅助本质与输出格式要求，须按以下专属技能方法论、思路与规范回答：",
    ]
    names: list[str] = []
    bundles: list[dict[str, Any]] = []
    used: list[str] = []
    budget_left = max(max_ref_chars, 0)

    for index, skill in enumerate(active, start=1):
        skill_id = int(skill.get("id") or 0)
        package = packages.get(skill_id)
        name = _truncate(str(skill.get("name") or ""), SKILL_DRAFT_NAME_MAX) or f"专属技能{index}"
        desc = _truncate(str(skill.get("description") or ""), SKILL_DRAFT_DESC_MAX)
        names.append(name)
        header = f"### 技能 {index}：{name}"
        if desc:
            header += f"（适用场景：{desc}）"
        lines.append(header)

        if package is None:
            lines.append(
                _clean_multiline(str(skill.get("instructions") or ""), SKILL_INJECT_MAX_CHARS)
            )
            continue

        lines.append(
            _clean_multiline(str(package.get("root_markdown") or ""), BUNDLE_ROOT_INJECT_MAX_CHARS)
        )
        references = [dict(item) for item in package.get("references") or []]
        if references:
            lines.append("")
            lines.append(f"【技能内知识库参考文件清单（共 {len(references)} 份）】")
            for reference in references[:BUNDLE_REF_CATALOG_MAX_ITEMS]:
                title = _truncate(str(reference.get("title") or ""), 40)
                hint = _truncate(str(reference.get("hint") or ""), 80)
                suffix = f" | {hint}" if hint else ""
                lines.append(f"- {reference.get('path')} | {title}{suffix}")
        commands = [dict(item) for item in package.get("commands") or []]
        if commands:
            lines.append("")
            lines.append("【可用斜杠模式（用户输入 /命令名 即切换答题规范）】")
            for command in commands:
                lines.append(
                    f"- /{command.get('name')} "
                    f"{_truncate(str(command.get('description') or ''), 60)}"
                )

        bundles.append(
            {"skill_id": skill_id, "name": name, "references": references, "commands": commands}
        )

        picks = _pick_references(
            package,
            grams,
            words,
            set(preferred_refs) if command_owner == skill_id else set(),
        )
        if picks and budget_left > 200:
            lines.append("")
            lines.append("【本次按需预加载的参考文档正文】")
            for reference in picks:
                path = str(reference.get("path") or "")
                try:
                    payload = skill_service.read_skill_package_file(skill_id, path)
                except (LookupError, ValueError):
                    continue
                content = str(payload.get("content") or "")
                remaining = budget_left
                if remaining <= 200 or not content:
                    break
                chunk = content[:remaining]
                lines.append(f"--- {path}（{payload.get('title') or path}）---")
                lines.append(chunk)
                budget_left -= len(chunk)
                used.append(path)

    result.update(
        {
            "block": "\n".join(lines),
            "names": names,
            "bundle_skills": bundles,
            "used_references": used,
            "has_bundle": bool(bundles),
            "active_command": command_name if command_owner is not None else "",
            "expanded_message": expanded_message if command_owner is not None else "",
        }
    )
    return result


def _build_goal_skills_prompt(
    goal_id: int | None,
    query_text: str = "",
    active_command: str | None = None,
    max_ref_chars: int = SKILL_REF_PRELOAD_MAX_CHARS,
) -> tuple[str, list[str]]:
    """构建目标专属 Skill 紧凑中文注入块，返回 `(注入块, 激活技能名列表)`。

    未绑定目标、目标不存在或目标下无激活 Skill 时静默返回 `("", [])`，确保零串味、零报错；
    旧单文本 Skill 维持 1800 字上限，完整包 Skill（`is_bundle=True`）注入完整主纲与参考目录。
    """
    injection = _build_skill_injection(
        goal_id,
        query_text=query_text,
        active_command=active_command,
        max_ref_chars=max_ref_chars,
    )
    return injection["block"], injection["names"]


def _append_skill_prompt(base_prompt: str, skill_block: str) -> str:
    """将目标专属 Skill 注入块拼装至基础 System Prompt 末尾。"""
    if not skill_block:
        return base_prompt
    return f"{base_prompt}\n\n{skill_block}"


# --------------------------------------------------------------------------------------
# 二、端点 1：POST /api/ai/plan-breakdown（30 秒极简拆计划，只读不写库）
# --------------------------------------------------------------------------------------

_PLAN_SYSTEM_PROMPT = (
    "你是面向自学者的极简学习规划教练。只输出合法 JSON 对象，不要解释文字。\n"
    "要求：围绕目标拆出 3~10 条两层扁平可执行小步，拒绝“努力学习/全面掌握”等空话；"
    "每步具体可落地（动作+产出），est_mins 在 5~240（优先 15~60 易启动），day_offset 在 0~90 按先后递增。\n"
    'JSON 格式：{"stage_summary":"≤60字路线摘要","tasks":[{"title":"≤36字具体微任务",'
    '"stage_label":"阶段标签如第1周·基础","est_mins":30,"day_offset":0}]}'
)


def _parse_plan_breakdown(raw: dict[str, Any], goal_title: str) -> dict[str, Any]:
    """校验并钳位 AI 拆解出的任务清单（est_mins 5~240、day_offset 0~90、最多 10 条）。"""
    raw_tasks = raw.get("tasks")
    if not isinstance(raw_tasks, list):
        raise ValueError("缺少 tasks 数组")

    tasks: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_tasks):
        if not isinstance(item, dict):
            continue
        title = _truncate(str(item.get("title") or ""), 120)
        if not title:
            continue
        stage_label = _truncate(str(item.get("stage_label") or ""), 40)
        est_mins = _clamp(
            _safe_int(item.get("est_mins"), 25),
            PLAN_MIN_EST_MINS,
            PLAN_MAX_EST_MINS,
        )
        day_offset = _clamp(
            _safe_int(item.get("day_offset"), idx),
            PLAN_MIN_DAY_OFFSET,
            PLAN_MAX_DAY_OFFSET,
        )
        tasks.append(
            {
                "title": title,
                "stage_label": stage_label,
                "est_mins": est_mins,
                "day_offset": day_offset,
            }
        )
        if len(tasks) >= PLAN_MAX_TASKS:
            break

    if not tasks:
        raise ValueError("有效任务条数为 0")

    stage_summary = _truncate(str(raw.get("stage_summary") or ""), 200)
    if not stage_summary:
        stage_summary = f"已将「{_truncate(goal_title, 40)}」拆解为 {len(tasks)} 个可执行小步。"

    return {"stage_summary": stage_summary, "tasks": tasks}


def plan_breakdown(payload: AiPlanBreakdownIn) -> dict[str, Any]:
    """根据目标与可用时长生成两层极简行动清单；严格只读，绝不自动写入数据库。"""
    profile = _require_active_profile()
    try:
        target_date = study_common.normalize_optional_date(payload.target_date, "目标截止日期")
    except ValueError as exc:
        raise AiServiceError(422, str(exc), "invalid_date") from exc

    lines = [f"学习目标：{payload.goal_title}", f"每日可用时长：{payload.daily_mins} 分钟"]
    if payload.description:
        lines.append(f"目标说明：{_truncate(payload.description, 300)}")
    if payload.current_level:
        lines.append(f"当前基础：{_truncate(payload.current_level, 120)}")
    if target_date:
        days_left = study_common.days_until(target_date)
        suffix = f"（距今 {days_left} 天）" if days_left is not None else ""
        lines.append(f"期望截止日：{target_date}{suffix}")

    skill_block, _ = _build_goal_skills_prompt(payload.goal_id)
    system_prompt = _append_skill_prompt(_PLAN_SYSTEM_PROMPT, skill_block)

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(lines)},
    ]
    return _call_json_llm(
        feature="plan_breakdown",
        profile=profile,
        messages=messages,
        parser=lambda data: _parse_plan_breakdown(data, payload.goal_title),
        temperature=0.35,
    )


# --------------------------------------------------------------------------------------
# 三、端点 2：POST /api/ai/feynman/probe（费曼拷打出题，仅 1~2 题）
# --------------------------------------------------------------------------------------

_PROBE_SYSTEM_PROMPT = (
    "你是严谨但温和的费曼导师。只输出合法 JSON 对象，不要解释文字。\n"
    "任务：阅读自学者的收工大白话小结，给出1~2句简短诊断，并提 1~2 个切中理解盲区、边界条件或实际迁移的追问（避免背书式定义题）。\n"
    'JSON 格式：{"diagnosis":"≤80字温和诊断","questions":["追问1","追问2"]}'
)


def _build_probe_context_line(
    reflection_id: int | None,
    goal_id: int | None,
    task_id: int | None,
) -> str:
    """按需拼出最多 1 行极简目标/任务背景，严格控制输入 Token。"""
    resolved_goal_id = goal_id
    resolved_task_id = task_id

    if reflection_id is not None and (resolved_goal_id is None or resolved_task_id is None):
        ref = reflection_service.get_reflection(reflection_id)
        if ref is not None:
            if resolved_goal_id is None:
                resolved_goal_id = ref.get("goal_id")
            if resolved_task_id is None:
                resolved_task_id = ref.get("task_id")

    parts: list[str] = []
    if resolved_task_id is not None:
        task = db_manager.get_task(resolved_task_id)
        if task is not None:
            parts.append(f"任务「{_truncate(task.get('title', ''), 40)}」")
            if resolved_goal_id is None:
                resolved_goal_id = task.get("goal_id")

    if resolved_goal_id is not None:
        goal = db_manager.get_goal(resolved_goal_id)
        if goal is not None:
            stage = _truncate(goal.get("current_stage", ""), 24)
            goal_desc = f"目标「{_truncate(goal.get('title', ''), 40)}」"
            if stage:
                goal_desc += f"（阶段：{stage}）"
            parts.insert(0, goal_desc)

    return "关联背景：" + " ｜ ".join(parts) if parts else ""


def _parse_feynman_probe(raw: dict[str, Any]) -> dict[str, Any]:
    """校验并严格裁剪追问数量至 1~2 题。"""
    questions = _extract_string_list(
        raw.get("questions"),
        max_items=FEYNMAN_MAX_QUESTIONS,
        max_item_chars=240,
    )
    if not questions:
        raise ValueError("追问列表为空")
    diagnosis = _truncate(str(raw.get("diagnosis") or ""), 240)
    if not diagnosis:
        diagnosis = "你的小结已经抓住了主干，试着用自己的话回答下面的小问题，检查是否存在理解盲区。"
    return {"diagnosis": diagnosis, "questions": questions}


def feynman_probe(payload: AiFeynmanProbeIn) -> dict[str, Any]:
    """根据用户大白话小结生成 1~2 个费曼追问，零写库。"""
    profile = _require_active_profile()
    context_line = _build_probe_context_line(
        payload.reflection_id,
        payload.goal_id,
        payload.task_id,
    )
    user_parts: list[str] = []
    if context_line:
        user_parts.append(context_line)
    user_parts.append(f"学习小结：{_clean_multiline(payload.user_note, 1500)}")

    resolved_goal_id = _resolve_goal_id(
        payload.goal_id,
        task_id=payload.task_id,
        reflection_id=payload.reflection_id,
    )
    skill_block, _ = _build_goal_skills_prompt(resolved_goal_id)
    system_prompt = _append_skill_prompt(_PROBE_SYSTEM_PROMPT, skill_block)

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(user_parts)},
    ]
    return _call_json_llm(
        feature="feynman_probe",
        profile=profile,
        messages=messages,
        parser=_parse_feynman_probe,
        temperature=0.4,
    )


# --------------------------------------------------------------------------------------
# 四、端点 3：POST /api/ai/feynman/evaluate（评估掌握度、提炼认知卡并自动回写）
# --------------------------------------------------------------------------------------

_EVALUATE_SYSTEM_PROMPT = (
    "你是费曼验收导师。只输出合法 JSON 对象，不要解释文字。\n"
    "任务：根据学习小结与逐题作答，评估真实掌握度 mastery_level（1=初识有明显偏差/答不上，2=基本掌握有细节盲区，3=扎实掌握讲透原理），"
    "对每道题给 1~2 句精准简评 feedback_list（长度与题数完全一致），"
    "提炼 3~5 句极简高质量「核心认知卡」knowledge_card（可直接用于复习），并给 1 句薄弱点提醒 gap_tip。\n"
    'JSON 格式：{"mastery_level":2,"feedback_list":["第1题简评"],"knowledge_card":"3~5句核心认知卡","gap_tip":"1句巩固建议"}'
)


def _parse_feynman_evaluate(raw: dict[str, Any], qa_count: int) -> dict[str, Any]:
    """钳位 mastery_level 至 1..3，并自动把 feedback_list 长度对齐到问答对数量。"""
    has_signal = any(
        raw.get(key) not in (None, "", [])
        for key in ("mastery_level", "feedback_list", "knowledge_card", "gap_tip")
    )
    if not has_signal:
        raise ValueError("评估返回缺少核心字段")

    mastery_level = _clamp(_safe_int(raw.get("mastery_level"), 2), 1, 3)

    feedback_list = _extract_string_list(
        raw.get("feedback_list"),
        max_items=qa_count,
        max_item_chars=280,
    )
    while len(feedback_list) < qa_count:
        feedback_list.append("回答已记录，建议结合下方核心认知卡再口头复述一遍关键逻辑。")

    knowledge_card = _clean_multiline(str(raw.get("knowledge_card") or ""), 1200)
    gap_tip = _truncate(str(raw.get("gap_tip") or ""), 240)
    if not knowledge_card:
        raise ValueError("缺少 knowledge_card")
    if not gap_tip:
        gap_tip = "主干概念已建立，下次复习时尝试不看笔记举一个真实场景例子巩固。"

    return {
        "mastery_level": mastery_level,
        "feedback_list": feedback_list,
        "knowledge_card": knowledge_card,
        "gap_tip": gap_tip,
    }


def feynman_evaluate(payload: AiFeynmanEvaluateIn) -> dict[str, Any]:
    """评估费曼问答掌握度并提炼认知卡；传入 `reflection_id` 时校验存在并自动回写数据库。"""
    profile = _require_active_profile()

    target_reflection: dict[str, Any] | None = None
    if payload.reflection_id is not None:
        target_reflection = reflection_service.get_reflection(payload.reflection_id)
        if target_reflection is None:
            raise AiServiceError(404, "该学习小结不存在，可能已被删除。", "not_found")

    goal_id = payload.goal_id
    if goal_id is None and target_reflection is not None:
        goal_id = target_reflection.get("goal_id")
        if goal_id is None and target_reflection.get("task_id") is not None:
            goal_id = _resolve_goal_id(task_id=target_reflection.get("task_id"))

    user_lines: list[str] = []
    if goal_id is not None:
        goal = db_manager.get_goal(goal_id)
        if goal is not None:
            user_lines.append(f"关联目标：{_truncate(goal.get('title', ''), 50)}")
    user_lines.append(f"原始小结：{_clean_multiline(payload.user_note, 1200)}")
    user_lines.append(f"费曼问答（共 {len(payload.qa_pairs)} 题，feedback_list 必须返回 {len(payload.qa_pairs)} 条）：")
    for idx, pair in enumerate(payload.qa_pairs, start=1):
        answer = _clean_multiline(pair.user_answer, 800) or "（暂未作答）"
        user_lines.append(f"Q{idx}：{_truncate(pair.question, 240)}\nA{idx}：{answer}")

    skill_block, _ = _build_goal_skills_prompt(goal_id)
    system_prompt = _append_skill_prompt(_EVALUATE_SYSTEM_PROMPT, skill_block)

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(user_lines)},
    ]
    result = _call_json_llm(
        feature="feynman_evaluate",
        profile=profile,
        messages=messages,
        parser=lambda data: _parse_feynman_evaluate(data, len(payload.qa_pairs)),
        temperature=0.25,
    )

    # 传入 reflection_id 时自动回写数据库（复用 reflection_service，不重复写 SQL）
    if payload.reflection_id is not None:
        ai_questions = [
            {
                "question": pair.question,
                "user_answer": pair.user_answer,
                "feedback": feedback,
            }
            for pair, feedback in zip(payload.qa_pairs, result["feedback_list"])
        ]
        updated = reflection_service.update_reflection(
            payload.reflection_id,
            {
                "mastery_level": result["mastery_level"],
                "knowledge_card": result["knowledge_card"],
                "ai_questions": ai_questions,
            },
        )
        if updated is None:  # pragma: no cover - 并发删除兜底
            raise AiServiceError(404, "该学习小结不存在，可能已被删除。", "not_found")

    return result


# --------------------------------------------------------------------------------------
# 五、端点 4：POST /api/ai/chat（绑定目标上下文伴学答疑，硬裁剪低 Token）
# --------------------------------------------------------------------------------------

_CHAT_BASE_SYSTEM_PROMPT = (
    "你是纯净克制的个人学习伴侣。请用清晰、通俗、有条理的中文直接回答自学者的疑问，"
    "优先用生活化类比或极简例子讲透原理，给出可立即动手的下一步小验证，不寒暄废话。"
)


def _build_chat_context(
    goal_id: int | None,
    injection: dict[str, Any] | None = None,
) -> tuple[str, str]:
    """构建伴学系统提示词与透明 `context_used` 说明；绑定目标不存在时抛 404。"""
    if goal_id is None:
        return _CHAT_BASE_SYSTEM_PROMPT, UNBOUND_CHAT_CONTEXT

    goal = db_manager.get_goal(goal_id)
    if goal is None:
        raise AiServiceError(404, "该学习目标不存在，可能已被删除。", "not_found")

    title = _truncate(goal.get("title", ""), 60)
    stage = _truncate(goal.get("current_stage", ""), 40)

    # 仅取最近最多 3 条有效认知卡/心得摘要，每条硬截断 <= 120 字
    raw_reflections = db_manager.list_reflections(goal_id=goal_id, limit=15)
    cards: list[str] = []
    for item in raw_reflections:
        source_text = str(item.get("knowledge_card") or "").strip() or str(item.get("user_note") or "").strip()
        if not source_text:
            continue
        cards.append(_truncate(source_text, CHAT_MAX_CARD_CHARS))
        if len(cards) >= CHAT_MAX_CARDS:
            break

    context_lines = [_CHAT_BASE_SYSTEM_PROMPT, f"当前绑定目标：{title}"]
    if stage:
        context_lines.append(f"当前学习阶段：{stage}")
    if cards:
        context_lines.append("用户最近沉淀的认知卡摘要：")
        for idx, snippet in enumerate(cards, start=1):
            context_lines.append(f"{idx}. {snippet}")

    stage_part = f"（阶段：{stage}）" if stage else ""
    cards_part = f"注入最近 {len(cards)} 条认知卡" if cards else "暂无历史认知卡"
    context_used = f"已绑定目标「{title}」{stage_part} · {cards_part}"

    # 专 Skill 专办：仅注入当前目标下激活态 Skill（单文本 <= 1800 字，完整包注入全量主纲 + 参考目录）
    payload = injection if injection is not None else _build_skill_injection(goal_id)
    if payload["block"]:
        context_lines.append("")
        context_lines.append(payload["block"])
        context_used += f" · 已启用 Skill：{'、'.join(payload['names'])}"

    return "\n".join(context_lines), context_used


def _build_reference_tools(bundles: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """为 `chat()` 挂载只读工具 `read_skill_reference`（仅当存在带参考文档的完整包）。"""
    available = [bundle for bundle in bundles if bundle.get("references")]
    if not available:
        return []

    catalog: list[str] = []
    for bundle in available[:2]:
        for reference in (bundle.get("references") or [])[:BUNDLE_REF_CATALOG_MAX_ITEMS]:
            catalog.append(f"skill_id={bundle['skill_id']} path={reference.get('path')}")
    listing = "；".join(catalog)
    if len(listing) > 1600:
        listing = f"{listing[:1600]}…"
    description = (
        "只读查阅当前目标已激活技能包内的参考文档全文。当需要具体考点细节、公式、"
        "评分细则或答题模板时调用，每次取一份，可按需多次调用。可选文件："
        f"{listing}"
    )
    return [
        {
            "type": "function",
            "function": {
                "name": READ_SKILL_REFERENCE_TOOL,
                "description": description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "技能包内相对路径，例如 references/xingce.md",
                        },
                        "skill_id": {
                            "type": "integer",
                            "description": "可选技能 id；缺省时自动匹配含该路径的激活技能",
                        },
                    },
                    "required": ["path"],
                },
            },
        }
    ]


def _assistant_tool_call_message(message: Any, tool_calls: list[Any]) -> dict[str, Any]:
    """把模型返回的 tool_calls 还原成可回传的 assistant 消息。"""
    content = _read_attr(message, "content")
    payload: list[dict[str, Any]] = []
    for call in tool_calls:
        function = _read_attr(call, "function")
        payload.append(
            {
                "id": str(_read_attr(call, "id", "") or ""),
                "type": "function",
                "function": {
                    "name": str(_read_attr(function, "name", "") or ""),
                    "arguments": str(_read_attr(function, "arguments", "") or ""),
                },
            }
        )
    return {
        "role": "assistant",
        "content": content if isinstance(content, str) else "",
        "tool_calls": payload,
    }


def _is_tools_rejected(exc: BaseException) -> bool:
    """判断异常是否为上游不支持 `tools` / function calling。"""
    status = getattr(exc, "status_code", None)
    if status in (400, 422, 501):
        return True
    message = str(exc).lower()
    return ("tool" in message or "function" in message) and any(
        token in message for token in ("not support", "unsupported", "不支持", "无法", "invalid")
    )


def _invoke_chat_with_degrade(
    *,
    client: Any,
    model: str,
    messages: list[dict[str, Any]],
    max_tokens: int,
    temperature: float,
    timeout: float,
    extra_body: dict[str, Any] | None,
    tools: list[dict[str, Any]] | None,
) -> Any:
    """单次补全；上游拒绝 `tools` / `extra_body` 时静默剥离后重试，绝不向用户抛错。"""
    variants: list[tuple[dict[str, Any] | None, list[dict[str, Any]] | None]] = [(extra_body, tools)]
    if tools:
        variants.append((extra_body, None))
    if extra_body:
        variants.append((None, None))

    for index, (body, tool_payload) in enumerate(variants):
        try:
            return _invoke_completion(
                client=client,
                model=model,
                messages=messages,
                max_tokens=max_tokens,
                temperature=temperature,
                timeout=timeout,
                extra_body=body,
                tools=tool_payload,
            )
        except Exception as exc:  # noqa: BLE001 - 仅用于判断是否需要降级剥离
            if index == len(variants) - 1:
                raise
            if not (_is_tools_rejected(exc) or _is_extra_body_rejected(exc)):
                raise
            logger.info("上游拒绝本轮扩展参数（tools=%s, extra_body=%s），剥离后静默重试", bool(tool_payload), bool(body))
    raise AiServiceError(502, EMPTY_RESPONSE_DETAIL, "empty_response")  # pragma: no cover - 理论不可达


def _execute_read_skill_reference(
    arguments_json: str,
    bundles: list[dict[str, Any]],
) -> tuple[str, str]:
    """执行只读翻书工具：白名单校验后返回参考全文（单次 <= 12000 字）。"""
    raw_arguments = str(arguments_json or "").strip()
    try:
        arguments = json.loads(raw_arguments) if raw_arguments else {}
    except (json.JSONDecodeError, ValueError):
        return '错误：工具参数不是合法 JSON，请传 {"path": "references/xxx.md"}。', ""
    if not isinstance(arguments, dict):
        return "错误：工具参数必须是 JSON 对象，例如 {\"path\": \"references/xxx.md\"}。", ""

    try:
        safe_path = skill_service.normalize_rel_path(str(arguments.get("path") or ""))
    except ValueError as exc:
        return f"错误：{exc}", ""

    candidates = [bundle for bundle in bundles if bundle.get("references")]
    raw_skill_id = arguments.get("skill_id")
    if raw_skill_id not in (None, ""):
        try:
            target_id = int(raw_skill_id)
        except (TypeError, ValueError):
            return "错误：skill_id 必须是整数。", ""
        candidates = [
            bundle for bundle in candidates if int(bundle.get("skill_id") or 0) == target_id
        ]
        if not candidates:
            return "错误：该 skill_id 不在当前目标已激活的技能包范围内。", ""

    matched: dict[str, Any] | None = None
    for bundle in candidates:
        if any(str(item.get("path") or "") == safe_path for item in bundle.get("references") or []):
            matched = bundle
            break
    if matched is None:
        available = "、".join(
            str(item.get("path") or "")
            for bundle in candidates
            for item in (bundle.get("references") or [])[:8]
        )
        return f"错误：参考文件「{safe_path}」不在白名单内。可查阅：{available or '（暂无可读文件）'}", ""

    try:
        payload = skill_service.read_skill_package_file(
            int(matched.get("skill_id") or 0), safe_path
        )
    except (LookupError, ValueError) as exc:
        return f"错误：{exc}", ""

    content = str(payload.get("content") or "")
    if len(content) > SKILL_REF_TOOL_MAX_CHARS:
        content = (
            content[:SKILL_REF_TOOL_MAX_CHARS]
            + "\n……（该文档较长已截断，如需要请指出具体小节再查阅）"
        )
    title = str(payload.get("title") or "")
    return f"【{safe_path}｜{title}】\n{content}", safe_path


def _chat_with_reference_tools(
    *,
    profile: dict[str, str],
    messages: list[dict[str, Any]],
    max_tokens: int,
    temperature: float,
    extra_body: dict[str, Any] | None,
    effort: str,
    tools: list[dict[str, Any]],
    bundles: list[dict[str, Any]],
    used_paths: list[str],
    has_image: bool,
) -> dict[str, Any]:
    """轨道 B：最多 2 轮自动工具回调的真 Agent 翻书循环（全程累计 Token 记一条日志）。"""
    model = profile["model"]
    base_url = str(profile.get("base_url") or "")
    if extra_body:
        call_max_tokens, timeout_secs = _effort_limits("chat", effort, max_tokens)
    else:
        call_max_tokens, timeout_secs = _resolve_completion_limits("chat", model, max_tokens)
    client = OpenAI(
        api_key=profile["api_key"] or "local-no-key",
        base_url=base_url,
        timeout=timeout_secs,
        max_retries=0,
    )

    total_prompt = 0
    total_completion = 0
    total_tokens = 0
    total_latency = 0
    reply = ""
    working = list(messages)

    for round_index in range(CHAT_TOOL_MAX_ROUNDS + 1):
        attach_tools = tools if round_index < CHAT_TOOL_MAX_ROUNDS else None
        started = time.perf_counter()
        try:
            response = _invoke_chat_with_degrade(
                client=client,
                model=model,
                messages=working,
                max_tokens=call_max_tokens,
                temperature=temperature,
                timeout=timeout_secs,
                extra_body=extra_body,
                tools=attach_tools,
            )
        except Exception as exc:  # noqa: BLE001 - 统一翻译成通俗中文业务异常
            elapsed = int((time.perf_counter() - started) * 1000)
            code = llm_service.classify_error(exc)
            raw_status = getattr(exc, "status_code", None)
            is_vision_rejected = has_image and (code == "bad_request" or raw_status in (400, 422))
            log_code = "vision_unsupported" if is_vision_rejected else code
            logger.warning("AI 调用失败（feature=chat, code=%s）：%s", log_code, exc)
            _safe_log(
                feature="chat",
                model=model,
                prompt_tokens=total_prompt,
                completion_tokens=total_completion,
                latency_ms=total_latency + elapsed,
                ok=False,
                error_code=log_code,
            )
            if is_vision_rejected:
                raise AiServiceError(400, VISION_UNSUPPORTED_DETAIL, "vision_unsupported") from exc
            status_code, detail = _ERROR_HTTP_MAP.get(code, _ERROR_HTTP_MAP["unknown"])
            raise AiServiceError(status_code, detail, code) from exc

        total_latency += int((time.perf_counter() - started) * 1000)
        prompt_tokens, completion_tokens, total_t = _extract_usage(response)
        total_prompt += prompt_tokens
        total_completion += completion_tokens
        total_tokens += total_t

        message = _first_message(response)
        raw_tool_calls = _read_attr(message, "tool_calls") if message is not None else None
        tool_calls = list(raw_tool_calls) if isinstance(raw_tool_calls, (list, tuple)) else []
        text = _extract_message_text(response)
        if not tool_calls or round_index >= CHAT_TOOL_MAX_ROUNDS:
            reply = text
            break

        working.append(_assistant_tool_call_message(message, tool_calls))
        for call_index, call in enumerate(tool_calls[:4]):
            function = _read_attr(call, "function")
            name = str(_read_attr(function, "name", "") or "")
            arguments = _read_attr(function, "arguments", "") or ""
            call_id = str(_read_attr(call, "id", "") or f"call_{round_index}_{call_index}")
            if name != READ_SKILL_REFERENCE_TOOL:
                working.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": "错误：不支持该工具，只能调用 read_skill_reference。",
                    }
                )
                continue
            content_result, used_path = _execute_read_skill_reference(str(arguments), bundles)
            if used_path and used_path not in used_paths:
                used_paths.append(used_path)
            working.append({"role": "tool", "tool_call_id": call_id, "content": content_result})

    if not reply:
        logger.warning("AI 翻书轮次结束时仍未获得正文（feature=chat）")
        _safe_log(
            feature="chat",
            model=model,
            prompt_tokens=total_prompt,
            completion_tokens=total_completion,
            latency_ms=total_latency,
            ok=False,
            error_code="empty_response",
        )
        raise AiServiceError(502, EMPTY_RESPONSE_DETAIL, "empty_response")

    _safe_log(
        feature="chat",
        model=model,
        prompt_tokens=total_prompt,
        completion_tokens=total_completion,
        latency_ms=total_latency,
        ok=True,
        error_code="",
    )
    return {
        "text": reply,
        "latency_ms": total_latency,
        "total_tokens": total_tokens,
        "used_references": used_paths,
    }


def chat(payload: AiChatIn) -> dict[str, Any]:
    """上下文伴学答疑：单文本 Skill 维持原低 Token 裁剪，完整包 Skill 自动升配并双轨按需翻书。

    T3.2a 起支持贴边伴学条 `Ctrl+V` 截图直问与五档思考强度；
    V2.1 起支持 `/斜杠命令` 自动展开、轨道 A 精准预加载与轨道 B 只读工具自主翻阅参考文档。
    """
    profile = _require_active_profile()

    # 复用学习舱单图校验：仅 JPEG / PNG / WebP Data URL 且 ≤ 1.5MB，非法直接 400
    attached_image = _validate_cabin_image(payload.image_data_url)

    raw_message = str(payload.message or "").strip()
    command_match = _SLASH_COMMAND_RE.match(raw_message)
    requested_command = command_match.group(1) if command_match else ""
    command_args = (command_match.group(2) or "").strip() if command_match else ""
    history_lines = [
        str(item.content or "")
        for item in payload.history
        if str(item.content or "").strip()
    ][-_REF_MAX_QUERY_HISTORY_LINES:]

    injection = _build_skill_injection(
        payload.goal_id,
        query_text=raw_message,
        history_lines=history_lines,
        active_command=requested_command,
        command_args=command_args,
        max_ref_chars=CHAT_REF_PRELOAD_MAX_CHARS,
    )
    has_bundle = bool(injection["bundle_skills"])
    active_command = str(injection["active_command"] or "")

    system_prompt, context_used = _build_chat_context(payload.goal_id, injection)

    history_items = BUNDLE_CHAT_MAX_HISTORY_ITEMS if has_bundle else CHAT_MAX_HISTORY_ITEMS
    history_chars = BUNDLE_CHAT_MAX_HISTORY_CHARS if has_bundle else CHAT_MAX_HISTORY_CHARS
    message_chars = BUNDLE_CHAT_MAX_MESSAGE_CHARS if has_bundle else 2000

    # 完整包伴学保留更长历史，未启用完整包时严格维持旧阈值（零破坏既有单测）
    non_empty_history = [
        item for item in payload.history if str(item.content or "").strip()
    ]
    trimmed_history = non_empty_history[-history_items:]

    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    for item in trimmed_history:
        messages.append(
            {
                "role": item.role,
                "content": _clean_multiline(item.content, history_chars),
            }
        )

    user_text = _clean_multiline(injection["expanded_message"] or payload.message, message_chars)
    if attached_image:
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": attached_image}},
                ],
            }
        )
    else:
        messages.append({"role": "user", "content": user_text})

    # 五档思考强度：仅当请求或全局配置显式选非 auto 档位时才生成 extra_body，默认零破坏
    effort, effort_explicit = _resolve_effective_effort(
        feature="chat",
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill="· 已启用 Skill：" in context_used,
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )

    tools = _build_reference_tools(injection["bundle_skills"])
    if tools:
        result = _chat_with_reference_tools(
            profile=profile,
            messages=messages,
            max_tokens=BUNDLE_CHAT_MAX_TOKENS,
            temperature=0.5,
            extra_body=extra_body,
            effort=effort,
            tools=tools,
            bundles=injection["bundle_skills"],
            used_paths=list(injection["used_references"]),
            has_image=bool(attached_image),
        )
    else:
        text_result = _call_text_llm(
            feature="chat",
            profile=profile,
            messages=messages,
            temperature=0.5,
            has_image=bool(attached_image),
            extra_body=extra_body,
            effort=effort,
            max_tokens_override=BUNDLE_CHAT_MAX_TOKENS if has_bundle else None,
        )
        result = {
            "text": text_result["text"],
            "latency_ms": text_result["latency_ms"],
            "total_tokens": text_result["total_tokens"],
            "used_references": list(injection["used_references"]),
        }

    used_references: list[str] = []
    for path in result["used_references"]:
        if path and path not in used_references:
            used_references.append(path)

    if attached_image:
        context_used = f"{context_used} + 附带截图"
    if active_command:
        context_used = f"{context_used} · 模式 /{active_command}"
    if used_references:
        filenames = "、".join(Path(item).name for item in used_references)
        context_used = f"{context_used} · 已翻阅参考：{filenames}"

    return {
        "reply": result["text"],
        "context_used": context_used,
        "latency_ms": result["latency_ms"],
        "total_tokens": result["total_tokens"],
        "skill_references_used": used_references,
        "active_command": active_command,
    }


# --------------------------------------------------------------------------------------
# 六、端点 5：POST /api/ai/weekly-review（Python 侧 0 Token 聚合 + 大模型精炼诊断）
# --------------------------------------------------------------------------------------

_WEEKLY_SYSTEM_PROMPT = (
    "你是理性温和的个人学习复盘顾问。只输出合法 JSON 对象，不要解释文字。\n"
    "任务：基于本地汇总的真实学习数据，提炼亮点 highlights、卡点/节奏风险 bottlenecks、"
    "下周可直接照做的小步建议 next_week_tips，每项 2~4 条简洁中文（每条 ≤ 50 字），不空喊口号不苛责。\n"
    'JSON 格式：{"highlights":["亮点1","亮点2"],"bottlenecks":["卡点1","卡点2"],"next_week_tips":["建议1","建议2"]}'
)


def _aggregate_period_stats(days: int) -> tuple[str, dict[str, Any], list[str]]:
    """Python 侧 0 Token 本地聚合最近 `days` 天的专注、任务、目标进度与认知卡摘录。"""
    end_str = study_common.today_str()
    end_date = date.fromisoformat(end_str)
    start_date = end_date - timedelta(days=days - 1)
    start_str = start_date.isoformat()
    period_label = f"最近 {days} 天（{start_str} ~ {end_str}）"

    focus_stats = db_manager.get_focus_stats(start_date=start_date, end_date=end_date)
    daily_activity = db_manager.get_daily_activity(start_date=start_date, end_date=end_date)
    active_days = sum(1 for day_item in daily_activity if day_item["focus_mins"] > 0)
    streak_days = db_manager.get_streak_days(reference_date=end_date)

    # 统计区间内已完成的行动项
    done_tasks = db_manager.list_tasks(status="done")
    completed_tasks = sum(
        1
        for task in done_tasks
        if task.get("completed_at") and start_str <= str(task["completed_at"])[:10] <= end_str
    )

    # 活跃目标进度（复用 goal_service 聚合）
    active_goals = goal_service.list_goals(status="active", today=end_str)
    goals_progress = [
        {
            "id": goal["id"],
            "title": goal["title"],
            "current_stage": goal["current_stage"],
            "completed_tasks": goal["completed_tasks"],
            "total_tasks": goal["total_tasks"],
            "total_focus_mins": goal["total_focus_mins"],
            "days_left": goal["days_left"],
        }
        for goal in active_goals
    ]

    # 区间内小结/认知卡（最多取 10 条最新摘录送给大模型）
    recent_reflections = db_manager.list_reflections(limit=200)
    period_reflections = [
        item for item in recent_reflections if start_str <= str(item.get("date") or "") <= end_str
    ]
    reflection_lines: list[str] = []
    for item in period_reflections[:WEEKLY_MAX_REFLECTIONS]:
        content = str(item.get("knowledge_card") or "").strip() or str(item.get("user_note") or "").strip()
        if not content:
            continue
        goal_title = _truncate(item.get("goal_title", ""), 20)
        prefix = f"【{goal_title}】" if goal_title else ""
        mastery = item.get("mastery_level", 0)
        mastery_tag = f"掌握度{mastery}/3 " if mastery else ""
        reflection_lines.append(
            f"- [{item['date']}] {prefix}{mastery_tag}{_truncate(content, WEEKLY_MAX_REFLECTION_CHARS)}"
        )

    stats_summary: dict[str, Any] = {
        "days": days,
        "start_date": start_str,
        "end_date": end_str,
        "total_focus_mins": focus_stats["total_focus_mins"],
        "completed_sessions": focus_stats["completed_sessions"],
        "total_sessions": focus_stats["total_sessions"],
        "active_days": active_days,
        "avg_daily_mins": round(focus_stats["total_focus_mins"] / days, 1),
        "streak_days": streak_days,
        "completed_tasks": completed_tasks,
        "reflections_count": len(period_reflections),
        "active_goals_count": len(active_goals),
        "goals_progress": goals_progress,
    }
    return period_label, stats_summary, reflection_lines


def _parse_weekly_review(raw: dict[str, Any]) -> dict[str, Any]:
    """校验并规整周报三段建议（每段最多 4 条，避免空结构）。"""
    highlights = _extract_string_list(raw.get("highlights"), max_items=WEEKLY_MAX_TIPS_PER_SECTION)
    bottlenecks = _extract_string_list(raw.get("bottlenecks"), max_items=WEEKLY_MAX_TIPS_PER_SECTION)
    next_week_tips = _extract_string_list(raw.get("next_week_tips"), max_items=WEEKLY_MAX_TIPS_PER_SECTION)

    if not (highlights or bottlenecks or next_week_tips):
        raise ValueError("周报三段建议均为空")

    if not highlights:
        highlights = ["已主动开启学习复盘，这一步本身就是稳住节奏的良好开端。"]
    if not bottlenecks:
        bottlenecks = ["当前记录样本还较少，可先保持每天 1 段短专注以积累节奏数据。"]
    if not next_week_tips:
        next_week_tips = ["明天挑 1 件 25 分钟内能启动的微任务，收工后花 10 秒写下 1 句收获。"]

    return {
        "highlights": highlights,
        "bottlenecks": bottlenecks,
        "next_week_tips": next_week_tips,
    }


def weekly_review(payload: AiWeeklyReviewIn) -> dict[str, Any]:
    """自动复盘周报：先在 Python 侧 0 Token 聚合统计，再交由大模型提炼三段建议。"""
    profile = _require_active_profile()
    period_label, stats_summary, reflection_lines = _aggregate_period_stats(payload.days)

    prompt_lines = [
        f"复盘周期：{period_label}",
        (
            f"专注统计：总专注 {stats_summary['total_focus_mins']} 分钟、"
            f"完成 {stats_summary['completed_sessions']} 段（发起 {stats_summary['total_sessions']} 段）、"
            f"活跃 {stats_summary['active_days']}/{stats_summary['days']} 天、"
            f"日均 {stats_summary['avg_daily_mins']} 分钟、当前连续 {stats_summary['streak_days']} 天。"
        ),
        (
            f"行动与沉淀：完成行动项 {stats_summary['completed_tasks']} 条、"
            f"记录小结/认知卡 {stats_summary['reflections_count']} 条。"
        ),
    ]

    goals_progress = stats_summary["goals_progress"][:WEEKLY_MAX_GOALS_IN_PROMPT]
    if goals_progress:
        prompt_lines.append("活跃目标进度：")
        for g in goals_progress:
            days_note = f"，剩 {g['days_left']} 天" if g["days_left"] is not None else ""
            prompt_lines.append(
                f"- {_truncate(g['title'], 30)}：任务 {g['completed_tasks']}/{g['total_tasks']}，"
                f"累计专注 {g['total_focus_mins']} 分钟{days_note}"
            )
    else:
        prompt_lines.append("活跃目标进度：暂无活跃目标（自由学习中）。")

    if reflection_lines:
        prompt_lines.append("最新小结/认知卡摘录：")
        prompt_lines.extend(reflection_lines)
    else:
        prompt_lines.append("最新小结/认知卡摘录：本周期暂无小结记录。")

    messages = [
        {"role": "system", "content": _WEEKLY_SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(prompt_lines)},
    ]
    ai_result = _call_json_llm(
        feature="weekly_review",
        profile=profile,
        messages=messages,
        parser=_parse_weekly_review,
        temperature=0.35,
    )
    return {
        "period_label": period_label,
        "stats_summary": stats_summary,
        "highlights": ai_result["highlights"],
        "bottlenecks": ai_result["bottlenecks"],
        "next_week_tips": ai_result["next_week_tips"],
        "latency_ms": ai_result["latency_ms"],
        "total_tokens": ai_result["total_tokens"],
    }


# --------------------------------------------------------------------------------------
# 七、通道 ③：AI 现场定制 Skill（`/api/ai/skills/generate`）& 超长文档浓缩（`/condense`）
# --------------------------------------------------------------------------------------

_SKILL_GENERATE_SYSTEM_PROMPT = (
    "你是面向自学者的教学方法论与低 Token 提示词专家。只输出合法 JSON 对象，不要任何解释文字。\n"
    "任务：根据自学者的定制需求与可选目标背景，设计一套可直接注入学习伴侣的「目标专属 Skill」草案。\n"
    "要求：\n"
    "1. name：清晰简练的中文技能名（建议 6~20 字，严禁超 60 字）；\n"
    "2. description：一句话适用场景与核心价值（严禁超 200 字）；\n"
    "3. instructions：400~1500 字高密度可执行指令（纯文本或轻量分点），必须涵盖角色定位、"
    "核心方法论/解题或拆解步骤、提问与纠偏原则、简洁输出结构；拒绝寒暄套话与空泛口号。\n"
    'JSON 格式：{"name":"技能名称","description":"一句话适用场景","instructions":"400~1500字高密度可执行指令"}'
)

_SKILL_CONDENSE_SYSTEM_PROMPT = (
    "你是精通低 Token 提示词工程的文档浓缩专家。只输出合法 JSON 对象，不要任何解释文字。\n"
    "任务：把冗长的第三方技能文档浓缩提炼为可直接注入学习伴侣的高密度可执行指令。\n"
    "要求：\n"
    "1. 完整保留核心方法论、关键解题/执行步骤、红线规则与输出格式；\n"
    "2. 删去寒暄介绍、安装脚本、重复案例与无效废话；\n"
    "3. name ≤ 60 字，description ≤ 200 字，instructions 严格控制在 1500 字以内且直接可执行。\n"
    'JSON 格式：{"name":"精炼技能名称","description":"一句话适用场景","instructions":"≤1500字高密度可执行指令"}'
)


def _parse_skill_draft(
    raw: dict[str, Any],
    *,
    fallback_name: str,
    fallback_description: str = "",
) -> dict[str, Any]:
    """校验并规整 AI 生成/浓缩返回的 Skill 草案（name <= 60、description <= 200、instructions <= 1500）。"""
    instructions = _clean_multiline(str(raw.get("instructions") or ""), SKILL_DRAFT_INSTRUCTIONS_MAX)
    if not instructions:
        raise ValueError("缺少有效核心指令 instructions")

    name = _truncate(str(raw.get("name") or ""), SKILL_DRAFT_NAME_MAX)
    if not name:
        name = _truncate(fallback_name, SKILL_DRAFT_NAME_MAX) or "目标专属学习技能"

    description = _truncate(str(raw.get("description") or ""), SKILL_DRAFT_DESC_MAX)
    if not description and fallback_description:
        description = _truncate(fallback_description, SKILL_DRAFT_DESC_MAX)

    return {
        "name": name,
        "description": description,
        "instructions": instructions,
    }


def generate_skill(payload: AiSkillGenerateIn) -> dict[str, Any]:
    """通道 ③：依据一句话需求与可选目标背景，现场生成目标专属 Skill 草案（只读不写库）。"""
    profile = _require_active_profile()

    goal_title = _truncate(payload.goal_title, 80)
    goal_desc = ""
    goal_stage = ""
    if payload.goal_id is not None:
        goal = db_manager.get_goal(payload.goal_id)
        if goal is not None:
            if not goal_title:
                goal_title = _truncate(str(goal.get("title") or ""), 80)
            goal_desc = _truncate(str(goal.get("description") or ""), 300)
            goal_stage = _truncate(str(goal.get("current_stage") or ""), 80)

    user_lines = [f"自学者定制需求：{_clean_multiline(payload.requirement, 500)}"]
    if goal_title:
        user_lines.append(f"关联学习目标：{goal_title}")
    if goal_stage:
        user_lines.append(f"当前学习阶段：{goal_stage}")
    if goal_desc:
        user_lines.append(f"目标补充说明：{goal_desc}")

    fallback_name = f"{goal_title}专属导师" if goal_title else _truncate(payload.requirement, 24)
    fallback_desc = _truncate(payload.requirement, 120)

    messages = [
        {"role": "system", "content": _SKILL_GENERATE_SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(user_lines)},
    ]
    return _call_json_llm(
        feature="skill_generate",
        profile=profile,
        messages=messages,
        parser=lambda data: _parse_skill_draft(
            data,
            fallback_name=fallback_name,
            fallback_description=fallback_desc,
        ),
        temperature=0.4,
    )


def condense_skill(payload: AiSkillCondenseIn) -> dict[str, Any]:
    """通道 ③：把超长第三方技能文档浓缩为 ≤ 1500 字高密度可执行指令（只读不写库）。"""
    profile = _require_active_profile()

    user_lines: list[str] = []
    ref_name = _truncate(payload.name, 80)
    if ref_name:
        user_lines.append(f"原始参考名称：{ref_name}")
    user_lines.append(f"待浓缩文档原文：\n{_clean_multiline(payload.raw_text, SKILL_CONDENSE_INPUT_MAX)}")

    messages = [
        {"role": "system", "content": _SKILL_CONDENSE_SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(user_lines)},
    ]
    return _call_json_llm(
        feature="skill_condense",
        profile=profile,
        messages=messages,
        parser=lambda data: _parse_skill_draft(
            data,
            fallback_name=ref_name or "浓缩学习技能",
        ),
        temperature=0.25,
    )


# --------------------------------------------------------------------------------------
# 八、Phase 3 · 学习舱低 Token 多模态视觉助教（`POST /api/ai/cabin-ask`）
# --------------------------------------------------------------------------------------

_CABIN_BASE_SYSTEM_PROMPT = (
    "你是纯净克制、严谨务实的个人桌面学习舱助教。请结合当前视频/PDF 的画面与文本上下文，"
    "用清晰、通俗、有条理的中文直接解答自学者的疑问，不寒暄废话。\n"
    "【防幻觉与精准引用铁律（必须严格遵守）】\n"
    "1. 分镜模式（storyboard）：附带图片是一张带高对比高亮编号（#1..#N）的时间轴分镜拼图，"
    "必须结合下方「分镜编号→时间戳索引表」与字幕按时间顺序提炼结构化课程重点，"
    "每条要点务必标注 [第X格 MM:SS]（例如 [第3格 14:22]），方便学习者点击一键回跳核对。\n"
    "2. 严禁脑补小字：如果缩略分镜格或画面里的公式、代码、参数或小字不够清晰，严禁猜测编造，"
    "必须明确指出「第 X 格公式/小字较密，建议点击该格或框选放大查看」。\n"
    "3. 画面优先于字幕同音误识别：当清晰原画（frame / crop 模式）中的文字、公式或代码与字幕文本发生冲突时，"
    "一律以清晰画面文字为准；当前片段或页面中未出现的内容必须如实说明未出现，绝不臆造。\n"
    "4. PDF 引用格式：回答 PDF 资料问题时，引用具体页码请写作「第 N 页」，方便前端一键定位。\n"
    "5. 配套讲义联动：若附带「配套 PDF 讲义」当前页正文，请将视频画面/字幕与讲义定义公式交叉对照讲解。"
)


def _build_handout_context(
    handout_resource_id: int | None,
    handout_page: int | None,
) -> tuple[str, str]:
    """0 Token 抽取视频配套 PDF 讲义当前页正文（`window=0`、硬控 ≤ 1000 字），失效静默回退空串。"""
    if handout_resource_id is None:
        return "", ""
    handout = db_manager.get_resource(int(handout_resource_id))
    if handout is None or handout.get("resource_type") != "pdf":
        return "", ""

    target_page = max(int(handout_page or handout.get("progress_value") or 1), 1)
    h_ctx = resource_service.build_context(handout, at=float(target_page), window=0)
    resolved_page = int(h_ctx.get("page") or target_page)
    h_title = _truncate(str(handout.get("title") or ""), 50)
    raw_text = str(h_ctx.get("text") or "").strip()

    if raw_text:
        trimmed = _clean_multiline(raw_text, CABIN_MAX_HANDOUT_TEXT_CHARS)
        block = f"【配套 PDF 讲义：{h_title} · 第 {resolved_page} 页】\n{trimmed}"
        return block, f"配套讲义第 {resolved_page} 页"

    if h_ctx.get("is_scanned_hint"):
        block = f"【配套 PDF 讲义：{h_title} · 第 {resolved_page} 页】该讲义页疑似扫描件，未能提取纯文本。"
        return block, f"配套讲义第 {resolved_page} 页（扫描页）"

    return "", ""


def _validate_cabin_image(raw_image: str | None) -> str:
    """校验单张多模态图片 Data URL 的合法性与 1.5MB 硬上限；不合法直接抛 HTTP 400。"""
    cleaned = str(raw_image or "").strip()
    if not cleaned:
        return ""
    lowered = cleaned.lower()
    if not any(lowered.startswith(prefix) for prefix in _CABIN_ALLOWED_IMAGE_PREFIXES):
        raise AiServiceError(
            400,
            "附带画面格式不支持，仅支持标准 JPEG / PNG / WebP 的 Base64 图片（单次最多 1 张）。",
            "invalid_image",
        )
    if len(cleaned) > CABIN_MAX_IMAGE_DATA_URL_CHARS:
        raise AiServiceError(
            400,
            "附带画面体积超出 1.5MB 上限，请降低清晰度或改用局部框选后再试。",
            "image_too_large",
        )
    return cleaned


def _format_cabin_anchor(resource_type: str, anchor_value: float, ctx: dict[str, Any]) -> str:
    """把当前锚点格式化为人类可读位置标签（视频时间戳或 PDF 页码）。"""
    if resource_type == "video":
        return resource_service.format_time_label(anchor_value)
    if resource_type == "pdf":
        page = ctx.get("page") or max(int(anchor_value or 1), 1)
        total = ctx.get("total_pages")
        return f"第 {page} / {total} 页" if total else f"第 {page} 页"
    return "当前位置"


def cabin_ask(payload: AiCabinAskIn) -> dict[str, Any]:
    """学习舱低 Token 视觉助教：单图硬限 + 编号分镜索引 + 0 Token 字幕/PDF 上下文 + 专 Skill 叠加。"""
    profile = _require_active_profile()

    try:
        resource = resource_service.get_resource(payload.resource_id)
    except resource_service.ResourceNotFoundError as exc:
        raise AiServiceError(404, str(exc), "not_found") from exc

    validated_image = _validate_cabin_image(payload.image_data_url)
    # 严控：仅 frame/crop/storyboard 模式且提供了单张合法图片时携带图像，text 模式绝不发图
    attached_image = validated_image if (validated_image and payload.mode != "text") else ""

    ctx = resource_service.build_context(resource, payload.anchor_value)
    resource_type = str(resource.get("resource_type") or "video")
    resource_title = _truncate(str(resource.get("title") or ""), 80)
    goal_id = resource.get("goal_id")
    goal_title = _truncate(str(resource.get("goal_title") or ""), 60)

    # 仅保留最多 12 格分镜索引
    cells = list(payload.cell_manifest[:CABIN_MAX_STORYBOARD_CELLS])

    # 自动叠加资料关联目标的 V1.6 专属 Skill（含完整包按用户提问精准预加载参考文档）
    skill_block, active_skill_names = _build_goal_skills_prompt(
        goal_id, query_text=payload.question
    )
    effort, effort_explicit = _resolve_effective_effort(
        feature="cabin_ask",
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill=bool(active_skill_names),
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )
    system_parts = [_CABIN_BASE_SYSTEM_PROMPT]
    if goal_title:
        system_parts.append(f"当前学习资料关联目标：{goal_title}")
    system_prompt = _append_skill_prompt("\n".join(system_parts), skill_block)

    # 构造文本提示体（0 Token 本地字幕/PDF 上下文 + 分镜索引 + 可选用户补充摘录）
    anchor_label = _format_cabin_anchor(resource_type, payload.anchor_value, ctx)
    mode_desc_map = {
        "text": "纯文本答疑模式（无附带画面）",
        "frame": "单帧原画模式（附带 1 张当前清晰画面）",
        "crop": "局部高清框选放大模式（附带 1 张用户框选的局部高清晰图）",
        "storyboard": "时间轴编号分镜模式（附带 1 张含高亮编号 #1..#N 的分镜拼图）",
    }
    type_label_map = {"video": "本地视频课程", "pdf": "本地 PDF 文档", "web": "网页课程"}

    user_lines = [
        f"【学习资料】{resource_title}（{type_label_map.get(resource_type, resource_type)}）",
        f"【当前位置】{anchor_label}",
        f"【提问模式】{mode_desc_map.get(payload.mode, payload.mode)}",
    ]

    if payload.mode == "storyboard" and cells:
        user_lines.append(f"【分镜编号→时间戳索引表（共 {len(cells)} 格，按时间递增）】")
        for cell in cells:
            cell_label = cell.label or resource_service.format_time_label(cell.timestamp)
            user_lines.append(f"- 第{cell.index}格（#{cell.index}）→ {cell_label}（{cell.timestamp:.1f}s）")

    if ctx.get("has_text") and ctx.get("text"):
        user_lines.append(f"【{ctx.get('source_label') or '当前片段文本'}】\n{ctx['text']}")
    elif ctx.get("is_scanned_hint") and ctx.get("source_label"):
        user_lines.append(f"【页面文本状态】{ctx['source_label']}")

    trimmed_extra = _clean_multiline(payload.extra_context, CABIN_MAX_EXTRA_CONTEXT_CHARS)
    if trimmed_extra:
        user_lines.append(f"【补充摘录与笔记】\n{trimmed_extra}")

    handout_block, handout_label = _build_handout_context(
        payload.handout_resource_id,
        payload.handout_page,
    )
    if handout_block:
        user_lines.append(handout_block)

    user_lines.append(f"【学习者提问】\n{_clean_multiline(payload.question, 2000)}")
    user_text = "\n\n".join(user_lines)

    # 历史严格裁剪：最多保留最近 4 条非空消息，单条 <= 500 字（严防历史重复扣费）
    non_empty_history = [
        item for item in payload.history if str(item.content or "").strip()
    ]
    trimmed_history = non_empty_history[-CABIN_MAX_HISTORY_ITEMS:]

    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    for item in trimmed_history:
        messages.append(
            {
                "role": item.role,
                "content": _clean_multiline(item.content, CABIN_MAX_HISTORY_CHARS),
            }
        )

    if attached_image:
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": attached_image}},
                ],
            }
        )
    else:
        messages.append({"role": "user", "content": user_text})

    result = _call_text_llm(
        feature="cabin_ask",
        profile=profile,
        messages=messages,
        temperature=0.35,
        has_image=bool(attached_image),
        extra_body=extra_body,
        effort=effort,
    )

    # 构造透明 context_used 说明
    context_parts: list[str] = []
    if attached_image:
        if payload.mode == "storyboard":
            context_parts.append(f"{len(cells)} 格分镜图" if cells else "分镜拼图")
        elif payload.mode == "crop":
            context_parts.append("局部高清框选图")
        else:
            context_parts.append("当前页画面" if resource_type == "pdf" else "当前清晰原画")
    else:
        context_parts.append("纯文本模式")

    if ctx.get("has_text"):
        if resource_type == "video":
            context_parts.append("外挂字幕")
        elif resource_type == "pdf":
            page_no = ctx.get("page")
            context_parts.append(f"PDF 第 {page_no} 页文本" if page_no else "PDF 文本")
        else:
            context_parts.append("资料文本")
    elif ctx.get("is_scanned_hint") and resource_type == "pdf":
        context_parts.append("扫描页提示")

    if trimmed_extra:
        context_parts.append("摘录/笔记补充")

    if handout_label:
        context_parts.append(handout_label)

    if active_skill_names:
        context_parts.append(f"已启用 Skill：{'、'.join(active_skill_names)}")

    return {
        "reply": result["text"],
        "context_used": " + ".join(context_parts),
        "mode": payload.mode,
        "latency_ms": result["latency_ms"],
        "total_tokens": result["total_tokens"],
    }


# --------------------------------------------------------------------------------------
# 九、Phase 3 · T3.1c 全篇课程总结低 Token 流水线（单段分窗提炼 + 全篇汇总缓存）
# --------------------------------------------------------------------------------------

_CABIN_SUMMARY_CHUNK_SYSTEM_PROMPT = (
    "你是严谨务实的个人课程要点提炼助教。现在处于长视频分段梳理的「单段提炼」阶段。\n"
    "要求：\n"
    "1. 结合该时段的编号分镜图（如有）、分镜时间戳索引、外挂字幕（如有）与可选配套讲义，"
    "提炼 3~6 条高信息密度的核心要点（覆盖核心概念、推导/代码、逻辑转折与易错提醒）；\n"
    "2. 每条要点必须以准确时间锚点开头，例如 `- [12:30] ...`（超过 1 小时用 `[HH:MM:SS]`），按时间先后排列；\n"
    "3. 严禁脑补分镜缩略格里看不清的小字、参数或公式：看不清时须注明「此处板书/公式较密，建议复核框选放大」；\n"
    "4. 拒绝寒暄、套话与重复铺垫，内部思考请保持极简并尽快直接输出精炼要点列表。"
)

_CABIN_SUMMARY_FULL_SYSTEM_PROMPT = (
    "你是纯净克制、结构清晰的个人桌面学习舱全篇课程总结助教。请用通俗、凝练、有条理的中文输出完整课程总结"
    "（内部思考请保持极简，尽快直接输出最终正文）。\n"
    "必须严格遵循以下四个 Markdown 标题结构（不要增删一级/二级大标题，不要输出寒暄开场白）：\n"
    "### 课程总览\n"
    "（1~2 句精准提炼本课主线、核心问题与最终收获）\n\n"
    "### 章节重点与时间轴\n"
    "（按先后顺序去重合并梳理各段主干：视频课程每条务必带 `[MM:SS]` 或 `[HH:MM:SS]` 锚点；"
    "PDF 文档每条务必带 `第 N 页` 锚点，方便学习者一键跳转核对）\n\n"
    "### 核心概念 / 公式与易错红线\n"
    "（提炼最值得沉淀记忆的定义、定理前提、关键公式/代码要点与常见误区）\n\n"
    "### 建议复核与框选细看\n"
    "（列出最值得二刷验证的关键时刻/页码，或画面小字较密/扫描页需框选放大的位置；无证据处绝不脑补）"
)

PDF_SCANNED_ONLY_DETAIL = "选定页面多为纯图片扫描版，建议在阅读器逐页拍图或框选重点公式提问。"

_CABIN_SUMMARY_TRANSCRIPT_SYSTEM_PROMPT = (
    "你是学霸级的个人课程复盘导师。现在基于全片精准逐字稿（带 `[MM:SS]` 锚点）、"
    "可选的高清板书终态图（2×2 拼图，单格 525×294）与可选配套 PDF 讲义，"
    "输出一份可直接合上视频背诵复盘的学霸讲义。\n"
    "【视觉校准语音铁律】\n"
    "1. 逐字稿来自离线语音识别，可能把专业术语听成同音错别字"
    "（如把「基期量」听成「机器量」、「拉动增长率」听成「拉动力涨率」）。"
    "凡高清板书终态图或配套讲义中出现的准确术语、公式、参数，一律以图/讲义为准自动纠偏，"
    "严禁沿用错误的同音词。\n"
    "2. 板书图与逐字稿冲突时以清晰板书为准；图上看不清的内容绝不猜测编造。\n"
    "3. 严禁满屏输出「字迹较密建议复核」「建议点击放大查看」之类废话，只在确实无法辨认的关键处用一句话点明。\n"
    "【输出结构（严格四段 Markdown，不增删标题、不写寒暄开场白）】\n"
    "### 课程核心脉络与考情定位\n"
    "（2~4 句讲清本课在整门考试/学科中的位置、主线逻辑与高频考法）\n\n"
    "### 完整知识点与解题方法论（带时间轴）\n"
    "（按逻辑章节组织而非流水账：每个知识块写清「识别特征 → 公式/推导/步骤 → 实操口诀」，"
    "并在每条开头标注准确的 `[MM:SS]` 跳转锚点，超过 1 小时用 `[HH:MM:SS]`）\n\n"
    "### 核心公式、速算口诀与易错红线\n"
    "（集中列出必须背下来的公式、适用前提、速算技巧与最容易踩的坑）\n\n"
    "### 自我复盘检验（3 道自测题与答案要点）\n"
    "（严格 3 道题，每题给出「题目 + 答案要点」，覆盖本课最易失分的三个关键点）"
)


def _format_cell_manifest_lines(cells: list[Any]) -> list[str]:
    """将最多 12 格分镜编号索引格式化为紧凑提示行。"""
    if not cells:
        return []
    lines = [f"【分镜编号→时间戳索引表（共 {len(cells)} 格，按时间递增）】"]
    for cell in cells:
        cell_label = cell.label or resource_service.format_time_label(cell.timestamp)
        lines.append(f"- 第{cell.index}格（#{cell.index}）→ {cell_label}（{cell.timestamp:.1f}s）")
    return lines


def cabin_summarize_chunk(payload: AiCabinSummarizeChunkIn) -> dict[str, Any]:
    """长视频单段分窗提炼（只读不写库，`max_tokens=500`，写 `cabin_summary_chunk` 日志）。"""
    profile = _require_active_profile()

    try:
        resource = resource_service.get_resource(payload.resource_id)
    except resource_service.ResourceNotFoundError as exc:
        raise AiServiceError(404, str(exc), "not_found") from exc

    if resource.get("resource_type") != "video":
        raise AiServiceError(400, "长视频分段提炼仅适用于视频课程资料。", "invalid_resource_type")

    validated_image = _validate_cabin_image(payload.image_data_url)
    start_sec = max(0.0, float(payload.start_sec))
    end_sec = max(start_sec, float(payload.end_sec))
    span_label = f"{resource_service.format_time_label(start_sec)} ~ {resource_service.format_time_label(end_sec)}"

    sub_ctx = resource_service.extract_subtitle_range(
        resource,
        start_sec,
        end_sec,
        max_chars=CABIN_SUMMARY_CHUNK_SUBTITLE_MAX,
    )
    handout_block = ""
    if payload.include_handout and payload.handout_resource_id is not None:
        handout_block, _ = _build_handout_context(payload.handout_resource_id, payload.handout_page)

    if not validated_image and not sub_ctx["has_text"]:
        raise AiServiceError(
            400,
            f"第 {payload.window_index} 段（{span_label}）缺少分镜图与外挂字幕，无法提炼内容。",
            "insufficient_context",
        )

    cells = list(payload.cell_manifest[:CABIN_MAX_STORYBOARD_CELLS])
    goal_id = resource.get("goal_id")
    goal_title = _truncate(str(resource.get("goal_title") or ""), 60)
    resource_title = _truncate(str(resource.get("title") or ""), 80)

    skill_block, active_skill_names = _build_goal_skills_prompt(
        goal_id, query_text=f"{resource_title} {start_sec} {end_sec}"
    )
    # 分段提炼默认「极速关闭」思考链，根治分段糊图狂烧思考 Token
    effort, effort_explicit = _resolve_effective_effort(
        feature="cabin_summary_chunk",
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill=bool(active_skill_names),
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )
    system_parts = [_CABIN_SUMMARY_CHUNK_SYSTEM_PROMPT]
    if goal_title:
        system_parts.append(f"当前课程关联学习目标：{goal_title}")
    system_prompt = _append_skill_prompt("\n".join(system_parts), skill_block)

    user_lines = [
        f"【课程名称】{resource_title}",
        f"【当前分段】第 {payload.window_index} / {payload.total_windows} 段（{span_label}）",
    ]
    user_lines.extend(_format_cell_manifest_lines(cells))
    if sub_ctx["has_text"]:
        user_lines.append(f"【{sub_ctx['source_label']}】\n{sub_ctx['text']}")
    else:
        user_lines.append("【字幕状态】该时段无外挂字幕，请主要依据分镜画面中的板书、PPT 与代码提炼，切勿脑补。")
    if handout_block:
        user_lines.append(handout_block)
    user_lines.append("请输出 3~6 条带 `[MM:SS]` 时间戳的本段核心要点。")
    user_text = "\n\n".join(user_lines)

    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    if validated_image:
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": validated_image}},
                ],
            }
        )
    else:
        messages.append({"role": "user", "content": user_text})

    result = _call_text_llm(
        feature="cabin_summary_chunk",
        profile=profile,
        messages=messages,
        temperature=0.3,
        has_image=bool(validated_image),
        extra_body=extra_body,
        effort=effort,
    )
    return {
        "window_index": payload.window_index,
        "span_label": span_label,
        "chunk_summary": result["text"],
        "latency_ms": result["latency_ms"],
        "total_tokens": result["total_tokens"],
    }


def _collect_transcript_images(payload: AiCabinSummarizeFullIn) -> list[str]:
    """合并主图与 `extra_images` 并逐张校验，总计最多 2 张高清 2×2 板书终态图。"""
    candidates: list[str] = []
    if str(payload.image_data_url or "").strip():
        candidates.append(str(payload.image_data_url))
    candidates.extend(str(item) for item in payload.extra_images)
    images: list[str] = []
    for raw in candidates[:CABIN_TRANSCRIPT_MAX_IMAGES]:
        validated = _validate_cabin_image(raw)
        if validated:
            images.append(validated)
    return images


def cabin_summarize_full(payload: AiCabinSummarizeFullIn) -> dict[str, Any]:
    """全篇课程总结最终汇总 / 短视频一步总结 / PDF 章节总结（`max_tokens=1200`，成功自动写本地缓存）。"""
    profile = _require_active_profile()

    try:
        resource = resource_service.get_resource(payload.resource_id)
    except resource_service.ResourceNotFoundError as exc:
        raise AiServiceError(404, str(exc), "not_found") from exc

    resource_type = str(resource.get("resource_type") or "video")
    if payload.mode == "pdf_range" and resource_type != "pdf":
        raise AiServiceError(400, "PDF 章节全篇总结仅适用于 PDF 文档资料。", "invalid_resource_type")
    if payload.mode in ("video_single", "video_chunks", "video_transcript") and resource_type != "video":
        raise AiServiceError(400, "视频全篇总结仅适用于本地视频课程资料。", "invalid_resource_type")

    resource_title = _truncate(str(resource.get("title") or ""), 80)
    goal_id = resource.get("goal_id")
    goal_title = _truncate(str(resource.get("goal_title") or ""), 60)

    skill_block, active_skill_names = _build_goal_skills_prompt(
        goal_id, query_text=f"{resource_title} {payload.span_label}"
    )
    # 全篇复盘：有激活 Skill 自动升档 high，否则 low（省 Token 且逻辑清晰）
    effort, effort_explicit = _resolve_effective_effort(
        feature=(
            "cabin_summary_transcript"
            if payload.mode == "video_transcript"
            else "cabin_summary_full"
        ),
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill=bool(active_skill_names),
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )
    system_parts = [_CABIN_SUMMARY_FULL_SYSTEM_PROMPT]
    if payload.mode == "video_transcript":
        system_parts = [_CABIN_SUMMARY_TRANSCRIPT_SYSTEM_PROMPT]
    if goal_title:
        system_parts.append(f"当前学习资料关联目标：{goal_title}")
    system_prompt = _append_skill_prompt("\n".join(system_parts), skill_block)

    handout_block = ""
    handout_label = ""
    if payload.include_handout and payload.handout_resource_id is not None and resource_type == "video":
        handout_block, handout_label = _build_handout_context(
            payload.handout_resource_id,
            payload.handout_page,
        )

    attached_images: list[str] = []
    span_label = _truncate(payload.span_label, 80) or "全片"
    mode_label = ""
    context_parts: list[str] = []
    user_lines: list[str] = [f"【学习资料】{resource_title}"]

    if payload.mode == "video_single":
        validated_image = _validate_cabin_image(payload.image_data_url)
        if validated_image:
            attached_images.append(validated_image)
        cells = list(payload.cell_manifest[:CABIN_MAX_STORYBOARD_CELLS])
        sub_ctx = resource_service.extract_subtitle_range(
            resource,
            payload.start_sec,
            payload.end_sec,
            max_chars=CABIN_SUMMARY_SINGLE_SUBTITLE_MAX,
        )
        if not attached_images and not sub_ctx["has_text"]:
            raise AiServiceError(
                400,
                "未能获取到视频分镜图或外挂字幕，请重试或补充外挂字幕后再生成全篇总结。",
                "insufficient_context",
            )
        mode_label = "短视频一步全篇总结"
        user_lines.append(f"【总结范围】{span_label}")
        user_lines.extend(_format_cell_manifest_lines(cells))
        if attached_images:
            context_parts.append(f"{len(cells)} 格全片分镜图" if cells else "全片分镜图")
        if sub_ctx["has_text"]:
            user_lines.append(f"【{sub_ctx['source_label']}】\n{sub_ctx['text']}")
            context_parts.append("外挂字幕")
        else:
            user_lines.append("【字幕状态】该视频暂无外挂字幕，请仅依据清晰可见的板书/PPT 分镜与讲义梳理。")
        if handout_block:
            user_lines.append(handout_block)
            context_parts.append(handout_label)
        user_lines.append("请严格按四段 Markdown 结构输出完整课程总结，每条时间轴要点带 `[MM:SS]`。")

    elif payload.mode == "video_chunks":
        # 长视频汇总严格纯文本，绝不附带图片
        cleaned_chunks = [
            _clean_multiline(str(item or ""), CABIN_SUMMARY_CHUNK_ITEM_MAX)
            for item in payload.chunk_summaries
            if str(item or "").strip()
        ][:CABIN_SUMMARY_MAX_CHUNKS]
        if not cleaned_chunks:
            raise AiServiceError(
                400,
                "缺少分段提炼结果，请先完成视频分窗提炼后再汇总全篇。",
                "missing_chunks",
            )
        mode_label = f"长视频 {len(cleaned_chunks)} 段分窗汇总"
        context_parts.append(f"{len(cleaned_chunks)} 段分镜提炼摘要")
        user_lines.append(f"【总结范围】{span_label}（共 {len(cleaned_chunks)} 段分窗提炼）")
        chunk_blocks = [
            f"--- 第 {idx} 段提炼 ---\n{chunk}"
            for idx, chunk in enumerate(cleaned_chunks, start=1)
        ]
        user_lines.append("【各时段分窗提炼原文】\n" + "\n\n".join(chunk_blocks))
        if handout_block:
            user_lines.append(handout_block)
            context_parts.append(handout_label)
        user_lines.append(
            "请将上述各段提炼融合去重，严格按四段 Markdown 结构输出整课全篇总结，保留精准 `[MM:SS]` 时间戳。"
        )

    elif payload.mode == "video_transcript":
        # 学霸级精准听课全篇复盘：均匀抽取全片逐字稿 + 0~2 张高清板书终态图视觉校准语音
        images = _collect_transcript_images(payload)
        attached_images = images
        sub_ctx = resource_service.extract_subtitle_range(
            resource,
            payload.start_sec,
            payload.end_sec,
            max_chars=CABIN_TRANSCRIPT_SUBTITLE_MAX,
            max_segments=CABIN_TRANSCRIPT_SEGMENT_MAX,
        )
        if not sub_ctx["has_text"]:
            raise AiServiceError(
                400,
                "该视频还没有可用的逐字稿字幕，请先在资料库点击「语音转写」生成精准字幕，"
                "或挂载已有的 .srt / .vtt 字幕后再使用精准听课总结。",
                "missing_transcript",
            )
        mode_label = "精准听课全篇复盘"
        user_lines.append(f"【总结范围】{span_label}")
        user_lines.append(
            f"【{sub_ctx['source_label']}】\n{sub_ctx['text']}"
        )
        context_parts.append(f"全片逐字稿 {sub_ctx['segment_count']} 句")
        if images:
            user_lines.append(
                f"【高清板书终态图】共 {len(images)} 张 2×2 拼图（单格 525×294）。"
                "请用它们校准逐字稿中的专业术语、公式与同音错别字。"
            )
            context_parts.append(f"{len(images)} 张高清板书校准图")
        if handout_block:
            user_lines.append(handout_block)
            context_parts.append(handout_label)
        user_lines.append(
            "请严格按四段 Markdown 结构输出可直接合上视频背诵复盘的学霸讲义，"
            "逐字稿中的同音错别字以高清板书图与配套讲义为准自动纠偏，并在每节标注精准 `[MM:SS]` 锚点。"
        )

    else:
        # PDF 区间 0 视觉 Token 纯文本全篇/章节总结
        try:
            pdf_ctx = resource_service.extract_pdf_pages_text(
                resource,
                start_page=payload.start_page or 1,
                end_page=payload.end_page or resource_service.PDF_RANGE_MAX_PAGES,
            )
        except resource_service.ResourceValidationError as exc:
            raise AiServiceError(400, str(exc), "invalid_resource_type") from exc

        if pdf_ctx["total_pages"] <= 0:
            raise AiServiceError(
                400,
                pdf_ctx["source_label"] or "暂时无法读取该 PDF 文档，请确认原文件完整且未加密。",
                "pdf_unreadable",
            )

        extracted_pages = max(int(pdf_ctx["extracted_pages"]), 1)
        scanned_pages: list[int] = list(pdf_ctx["scanned_pages"])
        valid_char_count = len(re.sub(r"\s+", "", pdf_ctx["text"]))
        mostly_scanned = (
            not pdf_ctx["has_text"]
            or (len(scanned_pages) >= extracted_pages and valid_char_count < 60)
            or (len(scanned_pages) / extracted_pages > 0.7 and valid_char_count < 120)
        )
        if mostly_scanned:
            raise AiServiceError(400, PDF_SCANNED_ONLY_DETAIL, "pdf_scanned_only")

        if not payload.span_label.strip() or payload.span_label.strip() == "全片":
            span_label = f"第 {pdf_ctx['start_page']}~{pdf_ctx['end_page']} 页（共 {pdf_ctx['total_pages']} 页）"
        mode_label = "PDF 0 视觉 Token 文本总结"
        context_parts.append(f"PDF 第 {pdf_ctx['start_page']}~{pdf_ctx['end_page']} 页正文")
        if scanned_pages:
            context_parts.append(f"{len(scanned_pages)} 页扫描页跳过")

        user_lines.append(f"【总结范围】{span_label}")
        if scanned_pages:
            scanned_preview = "、".join(f"第 {p} 页" for p in scanned_pages[:10])
            suffix = " 等" if len(scanned_pages) > 10 else ""
            user_lines.append(
                f"【扫描页提示】以下页面疑似图片/公式扫描页（可提取文字极少）：{scanned_preview}{suffix}，"
                "请在「建议复核与框选细看」中提醒用户逐页查看或框选放大。"
            )
        user_lines.append(f"【{pdf_ctx['source_label']}】\n{pdf_ctx['text']}")
        user_lines.append("请严格按四段 Markdown 结构输出本章节总结，所有页码引用统一写「第 N 页」。")

    if active_skill_names:
        context_parts.append(f"已启用 Skill：{'、'.join(active_skill_names)}")
    # 透明标注本次实际生效的思考强度档位（契约 3.3 / 第四节要求）
    context_parts.append(f"思考强度：{EFFORT_LABELS.get(effort, EFFORT_LABELS['auto'])}")

    user_text = "\n\n".join(user_lines)
    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    if attached_images:
        content: list[dict[str, Any]] = [{"type": "text", "text": user_text}]
        content.extend(
            {"type": "image_url", "image_url": {"url": image}} for image in attached_images
        )
        messages.append({"role": "user", "content": content})
    else:
        messages.append({"role": "user", "content": user_text})

    result = _call_text_llm(
        feature=(
            "cabin_summary_transcript"
            if payload.mode == "video_transcript"
            else "cabin_summary_full"
        ),
        profile=profile,
        messages=messages,
        temperature=0.3,
        has_image=bool(attached_images),
        extra_body=extra_body,
        effort=effort,
    )

    total_tokens = result["total_tokens"] + max(int(payload.prior_tokens or 0), 0)
    latency_ms = result["latency_ms"] + max(int(payload.prior_latency_ms or 0), 0)

    return resource_service.save_summary_cache(
        resource_id=payload.resource_id,
        summary_markdown=result["text"],
        span_label=span_label,
        mode_label=mode_label,
        context_used=" + ".join(context_parts),
        total_tokens=total_tokens,
        latency_ms=latency_ms,
    )


# --------------------------------------------------------------------------------------
# 十、Phase 3 · T3.2c 实时听课下课一键复盘总结（`POST /api/ai/live-summarize`）
# --------------------------------------------------------------------------------------

LIVE_SUMMARY_NO_TEXT_DETAIL = live_asr_service.NO_LIVE_TEXT_DETAIL
LIVE_SUMMARY_NOTES_MAX = 1500


def live_summarize(payload: AiLiveSummarizeIn) -> dict[str, Any]:
    """把 WASAPI 实时听写的内存逐字稿一键复盘为四段学霸讲义（0 落盘、1 次请求、Token 可控）。

    * 逐字稿经 `build_live_transcript_text(max_chars=14000, max_segments=800)` 均匀采样，
      与本地视频精准听课总结 100% 同源的 Token 成本上限；
    * 复用 `_CABIN_SUMMARY_TRANSCRIPT_SYSTEM_PROMPT`（四段讲义 + 3 道自测题 + 视觉校准语音铁律）；
    * 可选 0~2 张途中抓的板书图（复用 `_validate_cabin_image` 的 1.5MB 硬上限）与 ≤1500 字补充要点；
    * 五档思考强度 `auto` 下：有激活 Skill 自动升档 `high`，否则 `low`；日志 feature 记
      `cabin_summary_transcript`。
    """
    profile = _require_active_profile()

    snapshot = live_asr_service.get_transcript_snapshot()
    total_segments = int(snapshot.get("segment_count") or 0)
    elapsed_sec = round(float(snapshot.get("elapsed_sec") or 0.0), 1)
    transcript = live_asr_service.build_live_transcript_text(
        snapshot.get("segments") or [],
        max_chars=CABIN_TRANSCRIPT_SUBTITLE_MAX,
        max_segments=CABIN_TRANSCRIPT_SEGMENT_MAX,
    )
    if not transcript["has_text"]:
        raise AiServiceError(400, LIVE_SUMMARY_NO_TEXT_DETAIL, "missing_transcript")

    images: list[str] = []
    for raw_image in list(payload.extra_images)[:CABIN_TRANSCRIPT_MAX_IMAGES]:
        validated = _validate_cabin_image(raw_image)
        if validated:
            images.append(validated)

    goal_id = payload.goal_id
    goal_title = ""
    if goal_id is not None:
        goal = db_manager.get_goal(goal_id)
        if goal is None:
            raise AiServiceError(404, "该学习目标不存在，可能已被删除。", "not_found")
        goal_title = _truncate(str(goal.get("title") or ""), 60)

    skill_block, active_skill_names = _build_goal_skills_prompt(
        goal_id, query_text=f"{payload.title} {payload.extra_notes}"
    )
    effort, effort_explicit = _resolve_effective_effort(
        feature="cabin_summary_transcript",
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill=bool(active_skill_names),
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )

    system_parts = [_CABIN_SUMMARY_TRANSCRIPT_SYSTEM_PROMPT]
    if goal_title:
        system_parts.append(f"当前学习目标：{goal_title}")
    system_prompt = _append_skill_prompt("\n".join(system_parts), skill_block)

    title = _truncate(payload.title, 80) or "本节实时听课"
    elapsed_label = resource_service.format_time_label(elapsed_sec)
    user_lines = [
        f"【课程名称】{title}",
        f"【听课时长】{elapsed_label}（共听写 {total_segments} 句）",
        f"【{transcript['source_label']}】\n{transcript['text']}",
    ]
    notes = _clean_multiline(payload.extra_notes, LIVE_SUMMARY_NOTES_MAX)
    if notes:
        user_lines.append(f"【学习者补充要点】\n{notes}")
    if images:
        user_lines.append(
            f"【高清板书终态图】共 {len(images)} 张上课途中抓图。"
            "请用它们校准逐字稿中的专业术语、公式与同音错别字。"
        )
    user_lines.append(
        "请严格按四段 Markdown 结构输出可直接合上电脑背诵复盘的学霸讲义，"
        "逐字稿中的同音错别字以板书图与补充要点为准自动纠偏，并在每节标注精准 `[MM:SS]` 锚点。"
    )

    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    user_text = "\n\n".join(user_lines)
    if images:
        content: list[dict[str, Any]] = [{"type": "text", "text": user_text}]
        content.extend(
            {"type": "image_url", "image_url": {"url": image}} for image in images
        )
        messages.append({"role": "user", "content": content})
    else:
        messages.append({"role": "user", "content": user_text})

    result = _call_text_llm(
        feature="cabin_summary_transcript",
        profile=profile,
        messages=messages,
        temperature=0.3,
        has_image=bool(images),
        extra_body=extra_body,
        effort=effort,
    )

    context_parts = [f"实时听写 {total_segments} 句"]
    if int(transcript["segment_count"]) < total_segments:
        context_parts.append(f"均匀采样 {transcript['segment_count']} 句")
    context_parts.append(f"时长 {elapsed_label}")
    if images:
        context_parts.append(f"{len(images)} 张板书校准图")
    if notes:
        context_parts.append("补充要点")
    if active_skill_names:
        context_parts.append(f"已启用 Skill：{'、'.join(active_skill_names)}")
    context_parts.append(f"思考强度：{EFFORT_LABELS.get(effort, EFFORT_LABELS['auto'])}")

    return {
        "summary_markdown": result["text"],
        "segment_count": total_segments,
        "elapsed_sec": elapsed_sec,
        "context_used": " + ".join(context_parts),
        "latency_ms": result["latency_ms"],
        "total_tokens": result["total_tokens"],
    }


# --------------------------------------------------------------------------------------
# 十一、Phase 3 · T3.3c 结构化 AI 拆卡（`POST /api/ai/generate-flashcards`）
# --------------------------------------------------------------------------------------

FLASHCARD_SOURCE_MAX_CHARS = 10000
FLASHCARD_FRONT_MAX = 120
FLASHCARD_BACK_MAX = 240
FLASHCARD_HINT_MAX = 60
FLASHCARD_TAG_MAX = 24
FLASHCARD_OPTION_MAX = 80
FLASHCARD_OPTIONS_MIN = 2
FLASHCARD_OPTIONS_MAX = 4

_STYLE_LABELS: dict[str, str] = {
    "mixed": "问答卡与 4 选 1 选择题合理混搭",
    "qa": "全部为简短问答卡",
    "choice": "全部为 4 选 1 选择 / 完形填空卡",
}

# 最小信息原则：每张卡只考 1 个最小独立知识点，彻底剔除课程废话与寒暄
_FLASHCARDS_SYSTEM_PROMPT = (
    "你是极简高效的原子闪卡制卡师。只输出合法 JSON 对象，不要任何解释文字、不要 Markdown 代码块。\n"
    "【最小信息原则（铁律）】每张卡只考 1 个最小独立知识点（1 个公式 / 1 个常识 / 1 个解题套路 / 1 个单词或语法点），"
    "彻底剔除课程废话、寒暄、铺垫与章节标题；绝不允许把整段课程总结塞进一张卡，宁多张原子短卡，不出一张巨型长卡。\n"
    "【字段要求】front 简短精炼（≤ 60 字，只问一个点）；back 直给结论 / 公式 / 秒杀解析（≤ 120 字，不写解题过程客套话）；"
    "hint 为助记线索（≤ 30 字）；tag 为知识点标签（≤ 24 字）。\n"
    "【题型规则】card_style=choice 时全部出 4 选 1 选择题 / 完形填空卡（options 为 4 个简短选项，answer_index 为 0~3 的整数）；"
    "card_style=qa 时全部出简短问答卡（options 为 []，answer_index 为 null）；"
    "card_style=mixed 时合理混搭问答卡与 4 选 1 选择卡。\n"
    'JSON 格式：{"cards":[{"type":"qa","front":"≤60字单点问题","back":"≤120字结论或秒杀解析",'
    '"options":[],"answer_index":null,"hint":"≤30字助记线索","tag":"≤24字标签"}]}'
)


def _sanitize_flashcard_item(raw: Any) -> dict[str, Any] | None:
    """清洗单张模型返回卡：空 front/back 丢弃；choice 不合法时安全降级为 qa（绝不崩溃）。"""
    if not isinstance(raw, dict):
        return None
    front = _truncate(str(raw.get("front") or ""), FLASHCARD_FRONT_MAX)
    back = _truncate(str(raw.get("back") or ""), FLASHCARD_BACK_MAX)
    if not front or not back:
        return None

    hint = _truncate(str(raw.get("hint") or ""), FLASHCARD_HINT_MAX)
    tag = _truncate(str(raw.get("tag") or ""), FLASHCARD_TAG_MAX)
    declared_type = str(raw.get("type") or "").strip().lower()

    options: list[str] = []
    answer_index: int | None = None
    if declared_type == "choice":
        raw_options = raw.get("options")
        if isinstance(raw_options, list):
            for item in raw_options:
                text = _truncate(str(item or ""), FLASHCARD_OPTION_MAX)
                if text:
                    options.append(text)
                if len(options) >= FLASHCARD_OPTIONS_MAX:
                    break
        raw_index = raw.get("answer_index")
        index = raw_index if isinstance(raw_index, int) and not isinstance(raw_index, bool) else _safe_int(raw_index, -1)
        if len(options) >= FLASHCARD_OPTIONS_MIN and 0 <= index < len(options):
            answer_index = index
        else:
            # 畸形选择题自动降级为问答卡，保证前端永远拿到可用的卡片
            options = []

    return {
        "type": "choice" if answer_index is not None else "qa",
        "front": front,
        "back": back,
        "options": options,
        "answer_index": answer_index,
        "hint": hint,
        "tag": tag,
    }


def _parse_flashcards(raw: dict[str, Any], max_cards: int) -> list[dict[str, Any]]:
    """把模型返回的 `cards` 清洗为去空、按 front 去重、限长的卡片列表。"""
    raw_cards = raw.get("cards")
    if not isinstance(raw_cards, list):
        return []

    cards: list[dict[str, Any]] = []
    seen_fronts: set[str] = set()
    for item in raw_cards:
        card = _sanitize_flashcard_item(item)
        if card is None:
            continue
        key = card["front"]
        if key in seen_fronts:
            continue
        seen_fronts.add(key)
        cards.append(card)
        if len(cards) >= max_cards:
            break
    return cards


def generate_flashcards(payload: AiFlashcardsGenerateIn) -> dict[str, Any]:
    """把长讲义 / 笔记拆成原子短闪卡（最小信息原则，只读不写库，单次调用写 1 条 `llm_call_log`）。"""
    profile = _require_active_profile()

    goal_title = ""
    if payload.goal_id is not None:
        goal = db_manager.get_goal(payload.goal_id)
        if goal is None:
            raise AiServiceError(404, "该学习目标不存在，可能已被删除。", "not_found")
        goal_title = _truncate(str(goal.get("title") or ""), 60)

    skill_block, active_skill_names = _build_goal_skills_prompt(
        payload.goal_id, query_text=payload.source_text
    )
    effort, effort_explicit = _resolve_effective_effort(
        feature="flashcards_generate",
        requested=payload.thinking_effort,
        profile_effort=profile.get("thinking_effort", "auto"),
        has_active_skill=bool(active_skill_names),
    )
    extra_body = _build_extra_body(
        effort,
        explicit=effort_explicit,
        base_url=str(profile.get("base_url") or ""),
        model=str(profile.get("model") or ""),
    )

    system_parts = [_FLASHCARDS_SYSTEM_PROMPT]
    if goal_title:
        system_parts.append(f"当前学习目标：{goal_title}")
    system_prompt = _append_skill_prompt("\n".join(system_parts), skill_block)

    deck_name = _truncate(payload.deck_name, 60) or "临时卡组"
    user_lines = [
        f"【卡组名称】{deck_name}",
        f"【题型偏好】{_STYLE_LABELS.get(payload.card_style, _STYLE_LABELS['mixed'])}，共不超过 {payload.max_cards} 张（宁少勿滥）",
        f"【原始素材】\n{_clean_multiline(payload.source_text, FLASHCARD_SOURCE_MAX_CHARS)}",
        '请只输出 JSON 对象 {"cards": [...]}，每张卡只考 1 个最小独立知识点。',
    ]

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(user_lines)},
    ]
    raw_text, prompt_tokens, completion_tokens, total_tokens, latency_ms = _execute_completion(
        feature="flashcards_generate",
        profile=profile,
        messages=messages,
        temperature=0.3,
        extra_body=extra_body,
        effort=effort,
    )

    model = profile["model"]
    raw_obj = _extract_json_object(raw_text)
    cards = _parse_flashcards(raw_obj, payload.max_cards) if raw_obj is not None else []
    if not cards:
        logger.warning("AI 拆卡未获得任何有效卡片（feature=flashcards_generate）")
        _safe_log(
            feature="flashcards_generate",
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency_ms,
            ok=False,
            error_code="invalid_json",
        )
        raise AiServiceError(502, INVALID_JSON_DETAIL, "invalid_json")

    _safe_log(
        feature="flashcards_generate",
        model=model,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        latency_ms=latency_ms,
        ok=True,
        error_code="",
    )
    return {"cards": cards, "total_tokens": total_tokens, "latency_ms": latency_ms}

