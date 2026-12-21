"""工作流扁平人机交互卡片识别与一键断点恢复助手。"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import TYPE_CHECKING, Annotated, Any, Literal, TypeAlias, TypeGuard, get_args

from pydantic import (
    AliasChoices,
    BaseModel,
    BeforeValidator,
    Field,
    StrictStr,
    TypeAdapter,
    ValidationError,
)

from .options import FastGPTModel, RequestOptions
from .sse import (
    AsyncChatStream,
    ChatSseEvent,
    ChatStream,
    ChatStreamFinalResult,
    InteractiveSseEvent,
)

if TYPE_CHECKING:
    from .generated.models import ChatCompletionsV2Res
    from .generated.resources import AsyncChatResource, ChatResource

InteractiveCardStatus: TypeAlias = Literal["pending", "submitted", "expired"] | str


def _non_blank_str(value: Any) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


_NonBlankStr: TypeAlias = Annotated[str | None, BeforeValidator(_non_blank_str)]
_OptStr: TypeAlias = Annotated[
    str | None, BeforeValidator(lambda v: v if isinstance(v, str) else None)
]
_OptBool: TypeAlias = Annotated[
    bool | None, BeforeValidator(lambda v: v if isinstance(v, bool) else None)
]


class InteractiveCardMeta(FastGPTModel):
    """交互卡片顶层元信息（SSE interactive 事件与消息记录下发；非流式 completions_v2 省略）。"""

    interrupt_id: _NonBlankStr = Field(
        default=None,
        validation_alias=AliasChoices("interrupt_id", "interruptId"),
        serialization_alias="interruptId",
    )
    status: Annotated[InteractiveCardStatus | None, BeforeValidator(_non_blank_str)] = None


class UserSelectInteractiveOption(FastGPTModel):
    key: StrictStr
    value: StrictStr


class UserSelectInteractiveParams(FastGPTModel):
    description: _OptStr = None
    user_select_options: list[UserSelectInteractiveOption] = Field(
        validation_alias=AliasChoices("user_select_options", "userSelectOptions"),
        serialization_alias="userSelectOptions",
    )
    user_selected_val: _OptStr = Field(
        default=None,
        validation_alias=AliasChoices("user_selected_val", "userSelectedVal"),
        serialization_alias="userSelectedVal",
    )


class UserSelectInteractivePayload(InteractiveCardMeta):
    type: Literal["userSelect"] = "userSelect"
    params: UserSelectInteractiveParams


class UserInputInteractiveParams(FastGPTModel):
    description: _OptStr = None
    input_form: list[dict[str, Any]] = Field(
        validation_alias=AliasChoices("input_form", "inputForm"),
        serialization_alias="inputForm",
    )
    submitted: _OptBool = Field(
        default=None,
        description="已弃用只读兼容字段：非 pending 时出站派生为 true；请迁移使用顶层 status",
        deprecated=True,
    )


class UserInputInteractivePayload(InteractiveCardMeta):
    type: Literal["userInput"] = "userInput"
    params: UserInputInteractiveParams


class PaymentPauseInteractiveParams(FastGPTModel):
    description: _OptStr = None


class PaymentPauseInteractivePayload(InteractiveCardMeta):
    type: Literal["paymentPause"] = "paymentPause"
    params: PaymentPauseInteractiveParams


class InteractiveToolParams(FastGPTModel):
    tool_call_id: StrictStr = Field(
        min_length=1,
        validation_alias=AliasChoices("tool_call_id", "toolCallId"),
        serialization_alias="toolCallId",
    )
    arguments: StrictStr


class AgentAskInteractivePayload(InteractiveCardMeta):
    type: Literal["agentAsk"] = "agentAsk"
    params: InteractiveToolParams


class WorkflowBuilderPreviewInteractivePayload(InteractiveCardMeta):
    type: Literal["workflowBuilderPreview"] = "workflowBuilderPreview"
    params: InteractiveToolParams


class UnknownInteractivePayload(InteractiveCardMeta):
    """无法识别或结构不匹配已知交互协议时的独立判别分支。"""

    type: Literal["unknown"] = "unknown"
    raw_type: str = Field(
        validation_alias=AliasChoices("raw_type", "rawType"),
        serialization_alias="rawType",
    )
    params: dict[str, Any] | None = None
    raw: dict[str, Any]


_KnownUnion: TypeAlias = (
    UserSelectInteractivePayload
    | UserInputInteractivePayload
    | PaymentPauseInteractivePayload
    | AgentAskInteractivePayload
    | WorkflowBuilderPreviewInteractivePayload
)
InteractivePayload: TypeAlias = Annotated[
    _KnownUnion | UnknownInteractivePayload, Field(discriminator="type")
]


class InteractiveUserMessage(FastGPTModel):
    role: Literal["user"] = "user"
    content: str


_KNOWN_TYPES = frozenset(
    {"userSelect", "userInput", "paymentPause", "agentAsk", "workflowBuilderPreview"}
)
_PAYLOAD_CLASSES = (
    UserSelectInteractivePayload,
    UserInputInteractivePayload,
    PaymentPauseInteractivePayload,
    AgentAskInteractivePayload,
    WorkflowBuilderPreviewInteractivePayload,
    UnknownInteractivePayload,
)
_KNOWN_ADAPTER: TypeAdapter[_KnownUnion] = TypeAdapter(
    Annotated[_KnownUnion, Field(discriminator="type")]
)
_SSE_EVENT_CLASSES: tuple[type[BaseModel], ...] = tuple(
    cls
    for cls in get_args(get_args(ChatSseEvent)[0])
    if isinstance(cls, type) and issubclass(cls, BaseModel)
)


def _to_plain_dict(val: Any) -> dict[str, Any] | None:
    if isinstance(val, BaseModel):
        dumped = val.model_dump(mode="python", by_alias=True, exclude_none=True)
        return dumped if isinstance(dumped, dict) else None
    return dict(val) if isinstance(val, Mapping) else None


def _parse_interactive_payload(val: Any) -> InteractivePayload | None:
    if isinstance(val, _PAYLOAD_CLASSES):
        return val
    raw_dict = _to_plain_dict(val)
    if raw_dict is None:
        return None
    raw_type = _non_blank_str(raw_dict.get("type"))
    if raw_type is None:
        return None
    if raw_type in _KNOWN_TYPES:
        try:
            return _KNOWN_ADAPTER.validate_python(raw_dict)
        except ValidationError:
            pass
    interrupt_id = _non_blank_str(
        raw_dict["interrupt_id"] if "interrupt_id" in raw_dict else raw_dict.get("interruptId")
    )
    status = _non_blank_str(raw_dict.get("status"))
    raw_params = _to_plain_dict(raw_dict.get("params"))
    # 非已知类型需带对象 params 或非空 interruptId 才降级为 Unknown，避免误伤 SSE 事件与内容分片
    if raw_type not in _KNOWN_TYPES and raw_params is None and interrupt_id is None:
        return None
    return UnknownInteractivePayload(
        raw_type=raw_type,
        interrupt_id=interrupt_id,
        status=status,
        params=raw_params,
        raw=raw_dict,
    )


def is_user_select_interactive(
    payload: InteractivePayload | None,
) -> TypeGuard[UserSelectInteractivePayload]:
    return isinstance(payload, UserSelectInteractivePayload)


def is_user_input_interactive(
    payload: InteractivePayload | None,
) -> TypeGuard[UserInputInteractivePayload]:
    return isinstance(payload, UserInputInteractivePayload)


def is_payment_pause_interactive(
    payload: InteractivePayload | None,
) -> TypeGuard[PaymentPauseInteractivePayload]:
    return isinstance(payload, PaymentPauseInteractivePayload)


def is_agent_ask_interactive(
    payload: InteractivePayload | None,
) -> TypeGuard[AgentAskInteractivePayload]:
    return isinstance(payload, AgentAskInteractivePayload)


def is_workflow_builder_preview_interactive(
    payload: InteractivePayload | None,
) -> TypeGuard[WorkflowBuilderPreviewInteractivePayload]:
    return isinstance(payload, WorkflowBuilderPreviewInteractivePayload)


def extract_interactive(result: Any) -> InteractivePayload | None:
    """从非流式 completions_v2 响应、流式 final_result() 或消息记录卡片中提取扁平交互配置。"""
    if isinstance(result, _PAYLOAD_CLASSES):
        return result
    if isinstance(result, (ChatStreamFinalResult, InteractiveSseEvent)):
        return _parse_interactive_payload(result.interactive)
    if isinstance(result, _SSE_EVENT_CLASSES):
        return None
    if isinstance(result, BaseModel):
        if (top := _parse_interactive_payload(getattr(result, "interactive", None))) is not None:
            return top
        choices = getattr(result, "choices", None)
        if not isinstance(choices, list):
            return _parse_interactive_payload(result)
    elif isinstance(result, Mapping):
        if (top := _parse_interactive_payload(result.get("interactive"))) is not None:
            return top
        if (direct := _parse_interactive_payload(result)) is not None:
            return direct
        choices = result.get("choices")
    else:
        return None

    first = choices[0] if isinstance(choices, list) and choices else None
    msg = first.get("message") if isinstance(first, Mapping) else getattr(first, "message", None)
    content = msg.get("content") if isinstance(msg, Mapping) else getattr(msg, "content", None)
    if isinstance(content, list):
        first_pending: InteractivePayload | None = None
        first_card: InteractivePayload | None = None
        for item in content:
            raw = (
                item.get("interactive")
                if isinstance(item, Mapping)
                else getattr(item, "interactive", None)
            )
            if (parsed := _parse_interactive_payload(raw)) is not None:
                if parsed.status is None or parsed.status == "pending":
                    if parsed.type == "paymentPause":
                        return parsed
                    if first_pending is None:
                        first_pending = parsed
                if first_card is None:
                    first_card = parsed
        return first_pending if first_pending is not None else first_card
    return None


def is_interactive_pending(result: Any) -> bool:
    """判断对话响应、流式汇总结果或交互卡片是否处于待用户输入挂起状态。"""
    payload = extract_interactive(result)
    return payload is not None and (payload.status is None or payload.status == "pending")


def build_user_select_message(selected_value: str) -> InteractiveUserMessage:
    """构造符合 FastGPT ``dispatchUserSelect`` 协议的选项回复消息。"""
    return InteractiveUserMessage(role="user", content=selected_value)


def build_user_form_message(values: Mapping[str, Any]) -> InteractiveUserMessage:
    """构造符合 FastGPT ``dispatchFormInput`` 协议的表单提交消息。"""
    return InteractiveUserMessage(
        role="user",
        content=json.dumps(dict(values), ensure_ascii=False, separators=(",", ":")),
    )


def _reply_payload(
    chat_id: str,
    message: InteractiveUserMessage,
    interrupt_id: str | None,
    extra: Mapping[str, Any],
) -> dict[str, Any]:
    payload: dict[str, Any] = {**extra, "chat_id": chat_id, "messages": [message.model_dump()]}
    raw_extra = payload.pop("interruptId", None)
    resolved = _non_blank_str(interrupt_id if interrupt_id is not None else raw_extra)
    if resolved is not None:
        payload["interrupt_id"] = resolved
    return payload


class _InteractiveHelperMixin:
    def is_pending(self, result: Any) -> bool:
        return is_interactive_pending(result)

    def extract(self, result: Any) -> InteractivePayload | None:
        return extract_interactive(result)

    def build_user_select_message(self, selected_value: str) -> InteractiveUserMessage:
        return build_user_select_message(selected_value)

    def build_user_form_message(self, values: Mapping[str, Any]) -> InteractiveUserMessage:
        return build_user_form_message(values)


class ChatInteractiveHelper(_InteractiveHelperMixin):
    """挂载在同步 ``client.chat.interactive`` 上的工作流交互恢复助手。"""

    def __init__(self, chat_resource: ChatResource) -> None:
        self._chat = chat_resource

    def reply_user_select(
        self, *, chat_id: str, value: str, interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatCompletionsV2Res:
        return self._chat.completions_v2(
            _reply_payload(chat_id, build_user_select_message(value), interrupt_id, kwargs),
            request_options=request_options,
        )

    def reply_user_select_stream(
        self, *, chat_id: str, value: str, interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatStream:
        return self._chat.completions_v2_stream(
            _reply_payload(chat_id, build_user_select_message(value), interrupt_id, kwargs),
            request_options=request_options,
        )

    def reply_user_form(
        self, *, chat_id: str, values: Mapping[str, Any], interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatCompletionsV2Res:
        return self._chat.completions_v2(
            _reply_payload(chat_id, build_user_form_message(values), interrupt_id, kwargs),
            request_options=request_options,
        )

    def reply_user_form_stream(
        self, *, chat_id: str, values: Mapping[str, Any], interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatStream:
        return self._chat.completions_v2_stream(
            _reply_payload(chat_id, build_user_form_message(values), interrupt_id, kwargs),
            request_options=request_options,
        )


class AsyncChatInteractiveHelper(_InteractiveHelperMixin):
    """挂载在异步 ``async_client.chat.interactive`` 上的工作流交互恢复助手。"""

    def __init__(self, chat_resource: AsyncChatResource) -> None:
        self._chat = chat_resource

    async def reply_user_select(
        self, *, chat_id: str, value: str, interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatCompletionsV2Res:
        return await self._chat.completions_v2(
            _reply_payload(chat_id, build_user_select_message(value), interrupt_id, kwargs),
            request_options=request_options,
        )

    async def reply_user_select_stream(
        self, *, chat_id: str, value: str, interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> AsyncChatStream:
        return await self._chat.completions_v2_stream(
            _reply_payload(chat_id, build_user_select_message(value), interrupt_id, kwargs),
            request_options=request_options,
        )

    async def reply_user_form(
        self, *, chat_id: str, values: Mapping[str, Any], interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> ChatCompletionsV2Res:
        return await self._chat.completions_v2(
            _reply_payload(chat_id, build_user_form_message(values), interrupt_id, kwargs),
            request_options=request_options,
        )

    async def reply_user_form_stream(
        self, *, chat_id: str, values: Mapping[str, Any], interrupt_id: str | None = None,
        request_options: RequestOptions | None = None, **kwargs: Any,
    ) -> AsyncChatStream:
        return await self._chat.completions_v2_stream(
            _reply_payload(chat_id, build_user_form_message(values), interrupt_id, kwargs),
            request_options=request_options,
        )
