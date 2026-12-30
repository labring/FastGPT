import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import type { OpenAI } from 'openai';
import type {
  ChatCompletionCreateParams,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming
} from 'openai/resources';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  CompletionFinishReason,
  DatasetCiteMode,
  LLMCompletionUsage,
  StreamResponseType,
  UnStreamResponseType
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { AIApiRequestMeta } from '../../config';
import type { ToolCallEventType } from '../toolCall/type';
import type { FileClassificationContext } from '../../../../common/file/classification';

export type LLMAttachedMediaType =
  | ChatFileTypeEnum.image
  | ChatFileTypeEnum.audio
  | ChatFileTypeEnum.video;

export type LLMAttachedMediaMap = ReadonlyMap<string, LLMAttachedMediaType>;

export type ResponseEvents = ToolCallEventType & {
  // 普通回答文本增量。非 stream 响应也会在解析完成后触发一次，保持上层处理一致。
  onStreaming?: (e: { text: string }) => void;
  // reasoning 增量，来源可能是 reasoning_content，也可能是 <think> 标签解析结果。
  onReasoning?: (e: { text: string }) => void | Promise<any>;
};

// 根据 stream 字段把请求体收窄到 SDK 对应类型，避免调用 create 时丢失 stream 类型信息。
export type InferCompletionsBody<T> = T extends { stream: true }
  ? ChatCompletionCreateParamsStreaming
  : T extends { stream: false }
    ? ChatCompletionCreateParamsNonStreaming
    : ChatCompletionCreateParams;

// tools 同步用 FastGPT narrow 后的 ChatCompletionTool（function-only），
// 避免 SDK 联合类型透过 T['tools'] 漏到下游。
export type LLMRequestBodyType<T> = Omit<
  T,
  'model' | 'stop' | 'response_format' | 'messages' | 'tools'
> & {
  model: LLMModelDataType;
  stop?: string;
  response_format?: {
    type?: string;
    json_schema?: string;
  };
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];

  // Custom field
  retainDatasetCite?: DatasetCiteMode;
  toolCallMode?: 'toolChoice' | 'prompt';
  useVision?: boolean;
  useAudio?: boolean;
  useVideo?: boolean;
  extractFiles?: boolean;
  requestOrigin?: string;
};

export type CreateLLMResponseProps<
  T extends ChatCompletionCreateParams = ChatCompletionCreateParams
> = {
  throwError?: boolean;
  userKey?: OpenaiAccountType;
  body: LLMRequestBodyType<T>;
  /** 仅在服务端复用媒体分类结果，不进入模型请求体。 */
  fileContext?: FileClassificationContext;
  // 上层中断时返回 true。底层会 abort stream 并用 finish_reason=close 表达正常关闭。
  isAborted?: () => boolean | undefined | null;
  custonHeaders?: Record<string, string>;
  // 单次底层模型请求超时时间。辅助类 LLM 请求可传较短值，避免阻塞主链路。
  timeout?: number;
  /** 可取消底层 HTTP 请求，并在流式响应读取期间继续生效。 */
  signal?: AbortSignal;
  /** 覆盖 SDK 自动重试次数；探测调用由上层统一重试，避免隐藏的额外请求。 */
  maxRetries?: number;
  /** 即将发出底层模型请求时调用，用于记录真实请求起始时间。 */
  onRequestStart?: () => void;
  // finish_reason=length 时最多连续请求的次数，避免模型一直返回 length 造成死循环。
  maxContinuations?: number;
  // 是否保存 LLM 请求响应详情。内部辅助调用可关闭，避免污染用户可见的请求记录。
  saveLLMResponseRecord?: boolean;
  // 请求详情会通过 requestId 暴露给前端查询，必须绑定团队后才能落库。
  teamId: string;
} & ResponseEvents;

export type BlockedToolCallReason = 'moderation' | 'length' | 'invalid_args';

export type LLMResponse = {
  requestId: string;
  error?: any;
  isStreamResponse: boolean;
  answerText: string;
  reasoningText: string;
  toolCalls?: ChatCompletionMessageToolCall[];
  blockedToolCalls?: Record<string, BlockedToolCallReason>;
  finish_reason: CompletionFinishReason;
  responseEmptyTip?: string;
  usage: {
    calls?: ModelCallUsage[];
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    // 只给上层计费判断使用，不保存到 LLM request detail。
    usedUserOpenAIKey: boolean;
  };
  rawUsage?: LLMAccumulatedUsage;

  // 原始请求 messages 与最终 assistantMessage，供上层继续拼完整对话上下文。
  requestMessages: ChatCompletionMessageParam[];
  /** 本轮实际归一化并出站送达模型的媒体原始 URL -> 媒体类型映射，供 read_files 等工具判断媒体是否已附带。 */
  attachedMediaUrls?: LLMAttachedMediaMap;
  assistantMessage?: ChatCompletionMessageParam;
  completeMessages: ChatCompletionMessageParam[];
};

// stream 与非 stream parser 都返回这个中间结构，再由 createLLMResponse 聚合 token、finish reason 和详情。
export type CompleteParams = Pick<CreateLLMResponseProps<ChatCompletionCreateParams>, 'body'> &
  ResponseEvents;

export type CompleteResponse = Pick<
  LLMResponse,
  'answerText' | 'reasoningText' | 'toolCalls' | 'blockedToolCalls' | 'finish_reason'
> & {
  usage?: LLMCompletionUsage;
  error?: any;
};

export type LLMAccumulatedUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
};

export type CreateChatCompletionProps = {
  modelData: LLMModelDataType;
  body: ChatCompletionCreateParamsNonStreaming | ChatCompletionCreateParamsStreaming;
  userKey?: OpenaiAccountType;
  timeout?: number;
  /** 即将发出底层模型请求时调用，用于记录真实请求起始时间。 */
  onRequestStart?: () => void;
  // 仅透传给 OpenAI SDK 的请求配置，业务字段不要放这里。
  options?: OpenAI.RequestOptions;
};

export type CreateChatCompletionResult =
  | {
      response: StreamResponseType;
      isStreamResponse: true;
      requestMeta: AIApiRequestMeta;
    }
  | {
      response: UnStreamResponseType;
      isStreamResponse: false;
      requestMeta: AIApiRequestMeta;
    };
