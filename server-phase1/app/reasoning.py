"""推理强度 reasoning_effort 的统一校验与上游透传。

合法值：low / medium / high。上游 DeepSeek Chat Completions 支持顶层
reasoning_effort 参数，这里按调用方传入值原样透传；未传 None 时不写入
上游 payload，保持改动前的默认行为。
"""
from typing import Optional

ALLOWED_REASONING_EFFORTS = ("low", "medium", "high")
REASONING_EFFORT_ERROR = "reasoning_effort 参数非法；可选值：low、medium、high"


def validate_reasoning_effort(value: Optional[str]) -> Optional[str]:
    """校验并返回 reasoning_effort；None 表示未传，非法值抛 ValueError。"""
    if value is None:
        return None
    if not isinstance(value, str) or value not in ALLOWED_REASONING_EFFORTS:
        raise ValueError(REASONING_EFFORT_ERROR)
    return value


def apply_reasoning_effort(payload: dict, value: Optional[str]) -> dict:
    """仅当调用方传入合法值时向 LLM 请求 payload 增加顶层 reasoning_effort。"""
    effort = validate_reasoning_effort(value)
    if effort is not None:
        payload["reasoning_effort"] = effort
    return payload
