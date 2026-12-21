import type { ApiPromise } from '../core/apiPromise';
import type { ChatStream } from '../core/sse';
import type { RequestOptions } from '../core/types';
import type { ChatResource } from '../generated/resources';
import type { ChatCompletionsV2Req, ChatCompletionsV2Res } from '../generated/types';

/** 交互卡片生命周期状态（开放未知状态字符串分支以保证读取侧 fail-closed）。 */
export type InteractiveCardStatus = 'pending' | 'submitted' | 'expired' | (string & {});

/** 交互卡片顶层元信息（SSE `interactive`、非流式 `completions` 与消息记录统一返回；兼容旧服务端缺省场景）。 */
export type InteractiveCardMeta = {
  /** 服务端签发的不透明中断 ID，续跑时可透传至 `interruptId` 或 `interruptAnswers` 以精确校验目标交互断点 */
  interruptId?: string;
  /** 交互卡片状态；`'pending'`（或旧服务端缺省）表示待用户输入 */
  status?: InteractiveCardStatus;
};

export type UserSelectInteractiveOption = { key: string; value: string };

export type UserSelectInteractivePayload = InteractiveCardMeta & {
  type: 'userSelect';
  params: {
    description?: string;
    userSelectOptions: UserSelectInteractiveOption[];
    userSelectedVal?: string;
  };
};

export type UserInputInteractivePayload = InteractiveCardMeta & {
  type: 'userInput';
  params: {
    description?: string;
    inputForm: Array<Record<string, unknown>>;
    /** @deprecated 已弃用的只读兼容字段：服务端在 status !== 'pending' 时出站自动派生为 true；请迁移使用顶层 status */
    submitted?: boolean;
  };
};

export type PaymentPauseInteractivePayload = InteractiveCardMeta & {
  type: 'paymentPause';
  params: { description?: string };
};

export type InteractiveToolParams = {
  /** 模型返回的原始 tool call ID */
  toolCallId: string;
  /** 模型原始工具参数 JSON 字符串 */
  arguments: string;
};

export type AgentAskInteractivePayload = InteractiveCardMeta & {
  type: 'agentAsk';
  params: InteractiveToolParams;
};

export type WorkflowBuilderPreviewInteractivePayload = InteractiveCardMeta & {
  type: 'workflowBuilderPreview';
  params: InteractiveToolParams;
};

export type UnknownInteractivePayload = InteractiveCardMeta & {
  /** 无法识别或结构不匹配已知交互协议时的独立判别值，避免与已知分支重叠破坏严格类型收窄 */
  type: 'unknown';
  /** 服务端下发的原始交互类型名称 */
  rawType: string;
  params?: Record<string, unknown>;
  raw: Record<string, unknown>;
};

export type InteractivePayload =
  | UserSelectInteractivePayload
  | UserInputInteractivePayload
  | PaymentPauseInteractivePayload
  | AgentAskInteractivePayload
  | WorkflowBuilderPreviewInteractivePayload
  | UnknownInteractivePayload;

export type InteractiveUserMessage = { role: 'user'; content: string };

type ReplyInteractiveBase = Omit<ChatCompletionsV2Req, 'messages' | 'interruptId'> & {
  /** 待恢复的会话 ID */
  chatId: string;
  /** 交互断点续跑时传入的服务端中断 ID；未提供或为空白字符串时自动省略 */
  interruptId?: string | undefined;
};

export type ReplyUserSelectParams = ReplyInteractiveBase & {
  /** 用户所选选项的 value 字符串（需与 userSelectOptions[].value 一致） */
  value: string;
};

export type ReplyUserFormParams = ReplyInteractiveBase & {
  /** 表单字段键值对（键为 inputForm[].key），SDK 自动按服务端协议序列化为 JSON 文本 */
  values: Record<string, unknown>;
};

const isRecord = (val: unknown): val is Record<string, unknown> =>
  val !== null && typeof val === 'object' && !Array.isArray(val);

const nonBlank = (val: unknown): string | undefined =>
  typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;

const descField = (p: Record<string, unknown>): { description?: string } =>
  typeof p.description === 'string' ? { description: p.description } : {};

const isUserSelectOption = (val: unknown): val is UserSelectInteractiveOption =>
  isRecord(val) && typeof val.key === 'string' && typeof val.value === 'string';

const isInteractiveToolParams = (val: unknown): val is InteractiveToolParams =>
  isRecord(val) &&
  typeof val.toolCallId === 'string' &&
  val.toolCallId.length > 0 &&
  typeof val.arguments === 'string';

/**
 * 运行时校验并归一化服务端下发的扁平交互负载为严格可判别的 InteractivePayload。
 * 已知类型只有在 params 结构校验通过时才保留具体判别值，否则降级为 `type: 'unknown'`；
 * 未识别对象若既无 `params` 对象也无非空 `interruptId`，视为非交互负载返回 `null`。
 */
const parseInteractivePayload = (val: unknown): InteractivePayload | null => {
  if (!isRecord(val)) return null;
  const type = nonBlank(val.type);
  if (type === undefined) return null;

  const interruptId = nonBlank(val.interruptId);
  const status = nonBlank(val.status);
  const meta: InteractiveCardMeta = {
    ...(interruptId !== undefined ? { interruptId } : {}),
    ...(status !== undefined ? { status } : {})
  };
  const rawParams = isRecord(val.params) ? val.params : undefined;
  const passthroughRaw = type === 'unknown' && isRecord(val.raw) ? val.raw : undefined;
  const passthroughType = passthroughRaw ? nonBlank(val.rawType) : undefined;

  switch (type) {
    case 'userSelect':
      if (
        rawParams !== undefined &&
        Array.isArray(rawParams.userSelectOptions) &&
        rawParams.userSelectOptions.every(isUserSelectOption)
      ) {
        return {
          ...meta,
          type,
          params: {
            ...descField(rawParams),
            userSelectOptions: rawParams.userSelectOptions,
            ...(typeof rawParams.userSelectedVal === 'string'
              ? { userSelectedVal: rawParams.userSelectedVal }
              : {})
          }
        };
      }
      break;
    case 'userInput':
      if (
        rawParams !== undefined &&
        Array.isArray(rawParams.inputForm) &&
        rawParams.inputForm.every(isRecord)
      ) {
        return {
          ...meta,
          type,
          params: {
            ...descField(rawParams),
            inputForm: rawParams.inputForm,
            ...(typeof rawParams.submitted === 'boolean' ? { submitted: rawParams.submitted } : {})
          }
        };
      }
      break;
    case 'paymentPause':
      if (rawParams !== undefined) {
        return { ...meta, type, params: descField(rawParams) };
      }
      break;
    case 'agentAsk':
    case 'workflowBuilderPreview':
      if (isInteractiveToolParams(rawParams)) {
        return {
          ...meta,
          type,
          params: { toolCallId: rawParams.toolCallId, arguments: rawParams.arguments }
        };
      }
      break;
    default:
      // 非已知交互类型必须携带对象 params、非空 interruptId，或为已解析的 UnknownInteractivePayload 才降级
      if (passthroughType === undefined && rawParams === undefined && interruptId === undefined) {
        return null;
      }
  }

  return {
    ...meta,
    type: 'unknown',
    rawType: passthroughType ?? type,
    ...(rawParams !== undefined ? { params: rawParams } : {}),
    raw: passthroughType !== undefined && passthroughRaw !== undefined ? passthroughRaw : val
  };
};

/** 判断交互负载是否为 `userSelect` 节点。 */
export const isUserSelectInteractive = (
  payload: InteractivePayload | null | undefined
): payload is UserSelectInteractivePayload => payload?.type === 'userSelect';

/** 判断交互负载是否为 `userInput` 表单节点。 */
export const isUserInputInteractive = (
  payload: InteractivePayload | null | undefined
): payload is UserInputInteractivePayload => payload?.type === 'userInput';

/** 判断交互负载是否为 `paymentPause` 节点。 */
export const isPaymentPauseInteractive = (
  payload: InteractivePayload | null | undefined
): payload is PaymentPauseInteractivePayload => payload?.type === 'paymentPause';

/** 判断交互负载是否为 `agentAsk` 工具提问节点。 */
export const isAgentAskInteractive = (
  payload: InteractivePayload | null | undefined
): payload is AgentAskInteractivePayload => payload?.type === 'agentAsk';

/** 判断交互负载是否为 `workflowBuilderPreview` 方案确认节点。 */
export const isWorkflowBuilderPreviewInteractive = (
  payload: InteractivePayload | null | undefined
): payload is WorkflowBuilderPreviewInteractivePayload =>
  payload?.type === 'workflowBuilderPreview';

const isPendingPayload = (payload: InteractivePayload): boolean =>
  payload.status === undefined || payload.status === 'pending';

/**
 * 从非流式 `completionsV2` 响应、流式 `stream.finalResult()` 或消息记录卡片中提取扁平交互配置；
 * 数组包含多张并行卡片时按服务端 `priority=0` 规则优先返回 pending 态 `paymentPause` 卡片，
 * 其次返回首张待处理（`status` 缺省或为 `'pending'`）卡片，无待办时回退首张。
 */
export const extractInteractive = (result: unknown): InteractivePayload | null => {
  if (!isRecord(result)) return null;

  const direct = parseInteractivePayload(result.interactive) ?? parseInteractivePayload(result);
  if (direct !== null) return direct;

  const firstChoice = Array.isArray(result.choices) ? result.choices[0] : undefined;
  const content =
    isRecord(firstChoice) && isRecord(firstChoice.message)
      ? firstChoice.message.content
      : undefined;
  if (Array.isArray(content)) {
    let firstPending: InteractivePayload | null = null;
    let firstCard: InteractivePayload | null = null;
    for (const item of content) {
      const parsed = isRecord(item) ? parseInteractivePayload(item.interactive) : null;
      if (parsed === null) continue;
      if (isPendingPayload(parsed)) {
        if (parsed.type === 'paymentPause') return parsed;
        firstPending ??= parsed;
      }
      firstCard ??= parsed;
    }
    return firstPending ?? firstCard;
  }
  return null;
};

/** 判断对话结果或交互卡片是否处于待用户输入挂起状态（`status` 缺省或为 `'pending'` 时返回 `true`，其余状态 fail-closed）。 */
export const isInteractivePending = (result: unknown): boolean => {
  const payload = extractInteractive(result);
  return payload !== null && isPendingPayload(payload);
};

/** 构造符合 FastGPT `dispatchUserSelect` 协议的选项回复消息对象。 */
export const buildUserSelectMessage = (selectedValue: string): InteractiveUserMessage => ({
  role: 'user',
  content: selectedValue
});

/** 构造符合 FastGPT `dispatchFormInput` 协议的表单提交消息对象。 */
export const buildUserFormMessage = (values: Record<string, unknown>): InteractiveUserMessage => ({
  role: 'user',
  content: JSON.stringify(values)
});

/** 挂载在 `client.chat.interactive` 上的工作流交互恢复助手。 */
export class ChatInteractiveHelper {
  private readonly _chat: ChatResource;

  constructor(chatResource: ChatResource) {
    this._chat = chatResource;
  }

  private _reply(
    { interruptId, ...rest }: ReplyInteractiveBase,
    message: InteractiveUserMessage
  ): ChatCompletionsV2Req {
    const id = nonBlank(interruptId);
    return { ...rest, ...(id !== undefined ? { interruptId: id } : {}), messages: [message] };
  }

  /** 判断对话结果或交互卡片是否处于待用户输入挂起状态。 */
  isPending(result: unknown): boolean {
    return isInteractivePending(result);
  }

  /** 从非流式响应、流式聚合结果或消息记录卡片中提取扁平交互配置。 */
  extract(result: unknown): InteractivePayload | null {
    return extractInteractive(result);
  }

  /** 构造 `userSelect` 节点恢复消息。 */
  buildUserSelectMessage(selectedValue: string): InteractiveUserMessage {
    return buildUserSelectMessage(selectedValue);
  }

  /** 构造 `userInput` 表单节点恢复消息。 */
  buildUserFormMessage(values: Record<string, unknown>): InteractiveUserMessage {
    return buildUserFormMessage(values);
  }

  /** 以非流式方式提交 `userSelect` 选项并恢复工作流执行。 */
  replyUserSelect(
    { value, ...base }: ReplyUserSelectParams,
    options?: RequestOptions
  ): ApiPromise<ChatCompletionsV2Res> {
    return this._chat.completionsV2(this._reply(base, buildUserSelectMessage(value)), options);
  }

  /** 以流式 SSE 方式提交 `userSelect` 选项并恢复工作流执行。 */
  replyUserSelectStream(
    { value, ...base }: ReplyUserSelectParams,
    options?: RequestOptions
  ): Promise<ChatStream> {
    return this._chat.completionsV2Stream(
      this._reply(base, buildUserSelectMessage(value)),
      options
    );
  }

  /** 以非流式方式提交 `userInput` 表单并恢复工作流执行。 */
  replyUserForm(
    { values, ...base }: ReplyUserFormParams,
    options?: RequestOptions
  ): ApiPromise<ChatCompletionsV2Res> {
    return this._chat.completionsV2(this._reply(base, buildUserFormMessage(values)), options);
  }

  /** 以流式 SSE 方式提交 `userInput` 表单并恢复工作流执行。 */
  replyUserFormStream(
    { values, ...base }: ReplyUserFormParams,
    options?: RequestOptions
  ): Promise<ChatStream> {
    return this._chat.completionsV2Stream(this._reply(base, buildUserFormMessage(values)), options);
  }
}
