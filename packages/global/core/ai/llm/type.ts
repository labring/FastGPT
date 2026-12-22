import type openai from 'openai';
import type { CompletionUsage as OpenAICompletionUsage } from 'openai/resources';
import type { Stream } from 'openai/streaming';
import { audioFileType } from '../../../common/file/constants';
import { isInlineImageDataUri } from '../../../common/file/image/utils';
import z from 'zod';
import { optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { OpenObjectOpenApiMeta } from '../../../common/zod/openapi';
import { UserChatSelectSchema } from '../../chat/input/type';
import { ChatFileTypeEnum } from '../../chat/constants';

/* 通用类型 */
export const ChatCompletionContentPartTextSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
  key: z.string().optional()
});
// tool function
export const ChatCompletionMessageToolCallFunctionSchema = z.object({
  arguments: z.string().meta({ description: '工具参数' }),
  name: z.string().meta({ description: '工具名称' })
});

// Function call message
export const ChatCompletionMessageFunctionCallSchema =
  ChatCompletionMessageToolCallFunctionSchema.extend({
    id: z.string().optional().meta({ description: '工具调用 ID' }),
    toolName: z.string().optional().meta({ description: '工具名称' }),
    toolAvatar: z.string().optional().meta({ description: '工具头像' })
  });
export type ChatCompletionMessageFunctionCall = z.infer<
  typeof ChatCompletionMessageFunctionCallSchema
>;

/**
 * System message: 对齐 openai SDK 的 ChatCompletionSystemMessageParam
 * content 仅允许字符串或纯文本 part 数组
 */
export const ChatCompletionSystemMessageParamSchema = z.object({
  role: z.literal('system'),
  content: z.union([z.string(), z.array(ChatCompletionContentPartTextSchema)]),
  name: z.string().optional()
});
export type ChatCompletionSystemMessageParam = z.infer<
  typeof ChatCompletionSystemMessageParamSchema
>;

/* ---------- User Input message:  ChatCompletionContentPart schemas ----------
 * openai SDK 不导出 runtime zod schema，这里手写对齐 SDK 的联合类型，
 * 并加上 FastGPT 的扩展字段：所有分支可选 `key`，以及自定义 `file_url` 分支。
 * 外部再扩展新分支：
 *   z.discriminatedUnion('type', [
 *     ...ChatCompletionContentPartSchema.options,
 *     MyCustomPartSchema
 *   ])
 */
const IMAGE_DETAIL_VALUES = ['auto', 'low', 'high'] as const;
const AUDIO_FORMAT_VALUES = audioFileType
  .split(',')
  .map((item) => item.trim().replace(/^\./, ''))
  .filter(Boolean) as [string, ...string[]];
const NON_IMAGE_CHAT_FILE_TYPES = [
  ChatFileTypeEnum.audio,
  ChatFileTypeEnum.video,
  ChatFileTypeEnum.document,
  ChatFileTypeEnum.unknown,
  ChatFileTypeEnum.file
] as const;
const COMPLETION_FINISH_REASONS = [
  'error',
  'close',
  'abnormal_close',
  'stop',
  'length',
  'tool_calls',
  'content_filter',
  'function_call'
] as const;

export const ChatCompletionContentPartImageSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string(),
    detail: strictEnum(IMAGE_DETAIL_VALUES, {
      reason:
        '实时聊天与工具图片识别协议强校验，拒绝非法 detail 混入出站视觉请求或误将普通 JSON 识别为工具图片'
    }).optional()
  }),
  key: z.string().optional()
});
/** 工具图片只接受可发送的 http(s) URL 或非空图片 data URI。 */
const ChatCompletionToolImageUrlSchema = z.string().refine((url) => {
  if (isInlineImageDataUri(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Tool image url must be an http(s) URL or base64 image data URI');
export const ChatCompletionContentPartInputAudioSchema = z.object({
  type: z.literal('input_audio'),
  input_audio: z.object({
    data: z.string(),
    format: strictEnum(AUDIO_FORMAT_VALUES, {
      reason: '实时聊天音频入参协议强校验，拒绝不支持的音频格式静默降级后被后续转换丢弃'
    })
      .optional()
      .meta({ description: '已知音频格式；未知时省略，由模型接口处理音频内容' })
  }),
  key: z.string().optional()
});
// Qwen-Omni compatible video input branch.
export const ChatCompletionContentPartVideoSchema = z.object({
  type: z.literal('video_url'),
  video_url: z.object({
    url: z.string()
  }),
  key: z.string().optional()
});
// SDK 的 `file` 分支（base64 / file_id 输入）
export const ChatCompletionContentPartFileSchema = z.object({
  type: z.literal('file'),
  file: z.object({
    file_data: z.string().optional(),
    file_id: z.string().optional(),
    filename: z.string().optional()
  }),
  key: z.string().optional()
});
// FastGPT 自定义扩展：外链文件
export const ChatCompletionContentPartFileTypeSchema = z.object({
  type: z.literal('file_url'),
  name: z.string().optional(),
  url: z.string(),
  fileType: strictEnum(NON_IMAGE_CHAT_FILE_TYPES, {
    reason: '实时外链文件入参协议强校验，拒绝 image 或未知类型冒充非图片文件分片'
  }).optional(),
  key: z.string().optional()
});
/** FastGPT 结构化问答传输；模型请求适配时会转换为文本或工具结果。 */
export const ChatCompletionContentPartSelectSchema = z.object({
  type: z.literal('select'),
  select: UserChatSelectSchema,
  key: z.string().optional()
});

export const ChatCompletionContentPartSchema = z.discriminatedUnion('type', [
  ChatCompletionContentPartSelectSchema,
  ChatCompletionContentPartTextSchema,
  ChatCompletionContentPartImageSchema,
  ChatCompletionContentPartInputAudioSchema,
  ChatCompletionContentPartVideoSchema,
  ChatCompletionContentPartFileSchema,
  ChatCompletionContentPartFileTypeSchema
]);
export type ChatCompletionContentPart = z.infer<typeof ChatCompletionContentPartSchema>;
export type ChatCompletionContentPartText = z.infer<typeof ChatCompletionContentPartTextSchema>;

export const ChatCompletionUserMessageParamSchema = z.object({
  role: z.literal('user'),
  content: z.union([z.string(), z.array(ChatCompletionContentPartSchema)]),
  name: z.string().optional()
});
export type ChatCompletionUserMessageParam = z.infer<typeof ChatCompletionUserMessageParamSchema>;

/* ========= User end ===== */

/**
 * Tool message content part: FastGPT 内部扩展契约。
 *
 * 模型供应商的 tool message content 只接受字符串或文本 parts，openai SDK 的类型同样是
 * `string | ChatCompletionContentPartText[]`，不接受 image_url。这里允许 image_url
 * 是为了让工具能在内部链路里声明“取到的图片”，出站前由 loadRequestMessages 把图片
 * 拆成这一轮 tool 结果之后的 user 视觉消息，不会把图片直接发给供应商。
 */
export const ChatCompletionToolMessageContentPartSchema = z.union([
  ChatCompletionContentPartTextSchema,
  ChatCompletionContentPartImageSchema.extend({
    image_url: ChatCompletionContentPartImageSchema.shape.image_url.extend({
      url: ChatCompletionToolImageUrlSchema
    })
  })
]);
export type ChatCompletionToolMessageContentPart = z.infer<
  typeof ChatCompletionToolMessageContentPartSchema
>;

/**
 * Tool message: 对齐 openai SDK 的 ChatCompletionToolMessageParam，新增可选 `name`。
 * content 在内部允许带 image_url part（见上），出站时会转换；供应商只认字符串或文本 parts。
 */
export const ChatCompletionToolMessageParamSchema = z.object({
  role: z.literal('tool'),
  content: z.union([z.string(), z.array(ChatCompletionToolMessageContentPartSchema)]),
  tool_call_id: z.string(),
  name: z.string().optional()
});
export type ChatCompletionToolMessageParam = z.infer<typeof ChatCompletionToolMessageParamSchema>;

/**
 * Function message: 对齐 openai SDK 的 ChatCompletionFunctionMessageParam
 * SDK 已标记 deprecated，保留用于旧接口兼容
 */
export const ChatCompletionFunctionMessageParamSchema = z.object({
  role: z.literal('function'),
  content: z.string().nullable(),
  name: z.string()
});
export type ChatCompletionFunctionMessageParam = z.infer<
  typeof ChatCompletionFunctionMessageParamSchema
>;

/**
 * Assistant message: 对齐 openai SDK 的 ChatCompletionAssistantMessageParam
 * - content: 文本或 text/refusal part 数组，可空
 * - tool_calls / function_call（已废弃）/ audio / refusal 全部可选
 * - 新增 FastGPT 扩展 `interactive` 字段
 */
// SDK 的 refusal content part（仅出现在 assistant 消息里）
export const ChatCompletionContentPartRefusalSchema = z.object({
  type: z.literal('refusal'),
  refusal: z.string()
});
export type ChatCompletionContentPartRefusal = z.infer<
  typeof ChatCompletionContentPartRefusalSchema
>;
// SDK 的 ChatCompletionMessageToolCall（目前 type 只有 'function' 一种）
export const ChatCompletionMessageToolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: ChatCompletionMessageToolCallFunctionSchema
});
export type ChatCompletionMessageToolCall = z.infer<typeof ChatCompletionMessageToolCallSchema>;

export const ChatCompletionAssistantMessageParamSchema = z.object({
  role: z.literal('assistant'),
  content: z
    .union([
      z.string(),
      z.array(
        z.discriminatedUnion('type', [
          ChatCompletionContentPartTextSchema,
          ChatCompletionContentPartRefusalSchema
        ])
      )
    ])
    .nullish()
    .meta({
      description: 'Assistant message content',
      example: 'Hello, how are you?'
    }),
  tool_calls: z.array(ChatCompletionMessageToolCallSchema).optional().meta({
    description: '工具调用'
  }),
  // 已弃用：服务端断点由 chat_checkpoints 独占管理，入站 messages[].interactive 会被统一忽略。
  interactive: z
    .any()
    .optional()
    .meta({
      ...OpenObjectOpenApiMeta,
      deprecated: true,
      description: '已弃用：客户端入站交互载荷不再用于恢复工作流断点，服务端会统一忽略该字段'
    }),
  // 下面的几个，目前系统没用到
  audio: z.object({ id: z.string() }).nullish(),
  function_call: ChatCompletionMessageToolCallFunctionSchema.nullish().meta({
    description: '函数调用',
    deprecated: true
  }),
  name: z.string().optional(),
  refusal: z.string().nullish()
});
export type ChatCompletionAssistantMessageParam = z.infer<
  typeof ChatCompletionAssistantMessageParamSchema
>;

/* =====Assistant end ===== */

/**
 * Developer message: 对齐 openai SDK 的 ChatCompletionDeveloperMessageParam
 * o1+ 模型用 developer 消息代替 system
 */
export const ChatCompletionDeveloperMessageParamSchema = z.object({
  role: z.literal('developer'),
  content: z.union([z.string(), z.array(ChatCompletionContentPartTextSchema)]),
  name: z.string().optional()
});
export type ChatCompletionDeveloperMessageParam = z.infer<
  typeof ChatCompletionDeveloperMessageParamSchema
>;

/**
 * ChatCompletionMessageParam: 6 个 role 的 discriminated union
 * 每个分支附加 FastGPT 全局扩展字段：reasoning_content / dataId / hideInUI
 */
const messageParamExtraFields = {
  reasoning_content: z.string().optional(),
  dataId: z.string().optional(),
  hideInUI: z.boolean().optional()
};
export const ChatCompletionMessageParamSchema = z.discriminatedUnion('role', [
  ChatCompletionSystemMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionDeveloperMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionUserMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionAssistantMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionToolMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionFunctionMessageParamSchema.extend(messageParamExtraFields)
]);
export type ChatCompletionMessageParam = z.infer<typeof ChatCompletionMessageParamSchema>;

/* ---------- 持久化历史读契约（宽出降级） ----------
 * 实时 API 请求与工具结构化识别继续使用上方严格 Schema；持久化历史消息读取
 * （inputContext / toolResponses / tools[].content / contextCheckpointTail）使用下方 ReadSchema，
 * 避免跨版本或历史未知的多模态细分枚举阻断历史记录读取。
 */
const ChatCompletionContentPartImageReadSchema = ChatCompletionContentPartImageSchema.extend({
  image_url: ChatCompletionContentPartImageSchema.shape.image_url.extend({
    detail: optionalFallbackEnum(IMAGE_DETAIL_VALUES)
  })
});
const ChatCompletionContentPartInputAudioReadSchema =
  ChatCompletionContentPartInputAudioSchema.extend({
    input_audio: ChatCompletionContentPartInputAudioSchema.shape.input_audio.extend({
      format: optionalFallbackEnum(AUDIO_FORMAT_VALUES).meta({
        description: '已知音频格式；未知时省略，由模型接口处理音频内容'
      })
    })
  });
const ChatCompletionContentPartFileTypeReadSchema = ChatCompletionContentPartFileTypeSchema.extend({
  fileType: optionalFallbackEnum(NON_IMAGE_CHAT_FILE_TYPES)
});
const ChatCompletionContentPartReadSchema = z.discriminatedUnion('type', [
  ChatCompletionContentPartSelectSchema,
  ChatCompletionContentPartTextSchema,
  ChatCompletionContentPartImageReadSchema,
  ChatCompletionContentPartInputAudioReadSchema,
  ChatCompletionContentPartVideoSchema,
  ChatCompletionContentPartFileSchema,
  ChatCompletionContentPartFileTypeReadSchema
]);

/** 持久化历史读取专用用户消息契约：未知多模态细分枚举安全降级为 `undefined`。 */
export const ChatCompletionUserMessageParamReadSchema = ChatCompletionUserMessageParamSchema.extend(
  {
    content: z.union([z.string(), z.array(ChatCompletionContentPartReadSchema)])
  }
);

/** 持久化历史读取专用工具结构化内容分片契约：未知 `image_url.detail` 安全降级为 `undefined`。 */
export const ChatCompletionToolMessageContentPartReadSchema = z.union([
  ChatCompletionContentPartTextSchema,
  ChatCompletionContentPartImageReadSchema.extend({
    image_url: ChatCompletionContentPartImageReadSchema.shape.image_url.extend({
      url: ChatCompletionToolImageUrlSchema
    })
  })
]);

const ChatCompletionToolMessageParamReadSchema = ChatCompletionToolMessageParamSchema.extend({
  content: z.union([z.string(), z.array(ChatCompletionToolMessageContentPartReadSchema)])
});

/** 持久化历史读取专用完整消息契约（如 `contextCheckpointTail`）：未知多模态细分枚举安全降级为 `undefined`。 */
export const ChatCompletionMessageParamReadSchema = z.discriminatedUnion('role', [
  ChatCompletionSystemMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionDeveloperMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionUserMessageParamReadSchema.extend(messageParamExtraFields),
  ChatCompletionAssistantMessageParamSchema.extend(messageParamExtraFields),
  ChatCompletionToolMessageParamReadSchema.extend(messageParamExtraFields),
  ChatCompletionFunctionMessageParamSchema.extend(messageParamExtraFields)
]);

/* ========= Message end ===== */

/* ===== 一些自定义扩展类型 ===== */
/** OpenAI 兼容渠道的缓存扩展；prompt_tokens 包含缓存读取与创建。 */
export type LLMCompletionUsage = OpenAICompletionUsage & {
  cache_creation_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: OpenAICompletionUsage['prompt_tokens_details'] & {
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    cache_creation_tokens?: number;
  };
};

// Stream response
export type StreamResponseType = Stream<
  Omit<openai.Chat.Completions.ChatCompletionChunk, 'usage'> & {
    error?: any;
    usage?: LLMCompletionUsage | null;
  }
>;
export type UnStreamResponseType = Omit<openai.Chat.Completions.ChatCompletion, 'usage'> & {
  error?: any;
  usage?: LLMCompletionUsage;
};

// `z.literal(null)` 必须位于 `optionalFallbackEnum` 之前，确保显式 `null` 保持为 `null`，不被 `.catch(undefined)` 吞成 `undefined`。
export const CompletionFinishReasonSchema = z
  .union([z.literal(null), optionalFallbackEnum(COMPLETION_FINISH_REASONS)])
  .meta({ description: '模型完成原因' });
export type CompletionFinishReason = z.infer<typeof CompletionFinishReasonSchema>;

// 仅透出类型，避免客户端打包时将 openai 运行时 SDK（含后行断言正则）打入首屏 chunk。
export type * from 'openai';
export type * from 'openai/resources';

// openai v6 把 ChatCompletionTool 拆成 function | custom 联合，FastGPT 内部仅产/消费 function
import type {
  ChatCompletionFunctionTool,
  ChatCompletionReasoningEffort
} from 'openai/resources/chat/completions';
export type ChatCompletionTool = ChatCompletionFunctionTool;
export type ReasoningEffort = ChatCompletionReasoningEffort;

export type PromptTemplateItem = {
  title: string;
  desc: string;
  value: Record<string, string>;
};
