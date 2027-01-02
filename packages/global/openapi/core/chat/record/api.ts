import { ChatIdSchema } from '../../../../core/chat/schema';
import z from 'zod';
import { EntityIdStringSchema } from '../../../../common/string/entityId';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { strictEnum } from '../../../../common/zod/enum';
import { BoolSchema, IntSchema } from '../../../../common/zod';
import { OpenObjectOpenApiMeta } from '../../../../common/zod/openapi';
import { DatasetCiteItemSchema } from '../../../../core/dataset/type';
import type { GetDatasetDataMediaTimelineResponse } from '../../dataset/data/api';
import {
  LinkedListResponseSchema,
  LinkedPaginationSchema,
  PaginationPageSizeSchema
} from '../../../api';
import {
  ChatHistoryItemResReadSchema,
  ChatHistoryItemResSchema,
  ChatHistoryItemResSkeletonReadSchema,
  ClientAIChatItemReadSchema,
  ClientChatItemMiniSchema,
  PublicNodeResponseReadSchema,
  UserChatItemReadSchema,
  SystemChatItemSchema,
  ClientAIChatItemValueSchema,
  ResponseTagItemSchema
} from '../../../../core/chat/type';
import { AppTTSConfigInputSchema } from '../../app/common/api';
import { GetChatTypeEnum, MAX_EXTERNAL_QUOTE_CHUNKS } from '../../../../core/chat/constants';
import {
  createChatSourceInputSchema,
  transformChatSourceInput,
  createOutLinkChatTargetInputSchema,
  createOutLinkChatTargetQuerySchema,
  createPaginatedChatTargetInputSchema,
  transformChatAuthTargetInput
} from '../api';

const GetRecordTypeSchema = strictEnum(
  [GetChatTypeEnum.normal, GetChatTypeEnum.outLink, GetChatTypeEnum.home],
  {
    reason: '对话记录查询投影模式参数不可静默降级，非法值会绕过字段白名单返回全字段'
  }
);

const ResponseDetailModeSchema = strictEnum(['preview', 'full'] as const, {
  reason: '响应详情返回模式不可静默降级，非法值会破坏插件轻量预览与旧 OpenAPI 全量兼容契约'
});

/* ============================================================================
 * API: 获取对话响应详细数据
 * Route: GET /api/core/chat/record/getResData
 * Method: GET
 * Description: 根据 dataId 获取对话中某条 AI 回复的详细响应数据
 * ============================================================================ */

export const GetResDataQueryRawSchema = createOutLinkChatTargetQuerySchema({
  chatId: ChatIdSchema.optional().describe('会话ID'),
  dataId: z.string().describe('对话数据ID')
});
export const GetResDataQuerySchema = GetResDataQueryRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetResDataQueryType = z.infer<typeof GetResDataQueryRawSchema>;
export type GetResDataQueryRuntimeType = z.infer<typeof GetResDataQuerySchema>;

export const GetResDataResponseSchema = z
  .array(ChatHistoryItemResSchema)
  .meta({ description: '工作流各节点的执行响应详情列表' });
export type GetResDataResponseType = z.infer<typeof GetResDataResponseSchema>;

/* ============================================================================
 * API: 站内按需骨架树与单节点详情（getResDataSkeleton / getResDataNode）
 * ============================================================================ */
export const GetResDataSkeletonQueryRawSchema = createOutLinkChatTargetQuerySchema({
  chatId: ChatIdSchema.optional().meta({ example: 'chat123', description: '会话 ID' }),
  dataId: z.string().meta({ example: 'item_abc123', description: '对话消息 dataId' }),
  hydratePluginOutput: BoolSchema.optional().meta({
    example: false,
    description: '是否同程仅水合顶层 pluginOutput 节点（单 RTT 加载并隔离其余大节点故障）'
  })
});
export const GetResDataSkeletonQuerySchema = GetResDataSkeletonQueryRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetResDataSkeletonQueryType = z.infer<typeof GetResDataSkeletonQueryRawSchema>;
export const GetResDataSkeletonResponseSchema = z
  .union([z.array(ChatHistoryItemResSkeletonReadSchema), z.array(PublicNodeResponseReadSchema)])
  .meta({ description: '工作流节点轻量骨架列表（外置节点带 offloaded: true）' });
export type GetResDataSkeletonResponseType = z.infer<typeof GetResDataSkeletonResponseSchema>;

export const GetResDataNodeQueryRawSchema = createOutLinkChatTargetQuerySchema({
  chatId: ChatIdSchema.min(1).meta({ example: 'chat123', description: '会话 ID' }),
  dataId: z.string().min(1).meta({ example: 'item_abc123', description: '对话消息 dataId' }),
  nodeResponseId: z.string().min(1).meta({ example: 'res_node_1', description: '目标节点响应 ID' }),
  parentId: z.string().optional().meta({ example: 'res_parent_1', description: '父响应 ID' }),
  locator: z.string().min(1).max(2048).optional().meta({
    example: 'eyJ2IjoxfQ.signature',
    description: '骨架签发的单节点定位令牌（含版本与防篡改签名），传入时后端按需只读目标行'
  })
});
export const GetResDataNodeQuerySchema = GetResDataNodeQueryRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetResDataNodeQueryType = z.infer<typeof GetResDataNodeQueryRawSchema>;
export const GetResDataNodeResponseSchema = z
  .union([z.array(ChatHistoryItemResReadSchema), z.array(PublicNodeResponseReadSchema)])
  .meta({ description: '定向水合后的目标逻辑节点（或外置祖先子树，外链非插件返回公开投影）' });
export type GetResDataNodeResponseType = z.infer<typeof GetResDataNodeResponseSchema>;

/* ============================================================================
 * API: 删除对话消息
 * Route: DELETE /api/core/chat/record/delete
 * Method: DELETE
 * Description: 软删除指定消息，同事务清空活跃断点并定格末尾未闭环交互卡片为 expired
 * Tags: ['Chat', 'Delete']
 * ============================================================================ */

export const DeleteChatRecordBodyRawSchema = createOutLinkChatTargetInputSchema({
  chatId: ChatIdSchema.meta({ example: 'chat123', description: '会话 ID' }),
  contentId: z.string().optional().meta({
    example: 'content123',
    description: '要删除的消息 ID'
  }),
  contentIds: z
    .array(z.string().trim())
    .optional()
    .meta({
      example: ['content123', 'content456'],
      description: '要删除的消息 ID 列表'
    })
});
export const DeleteChatRecordBodySchema = DeleteChatRecordBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type DeleteChatRecordBodyType = z.infer<typeof DeleteChatRecordBodyRawSchema>;
export type DeleteChatRecordBodyRuntimeType = z.infer<typeof DeleteChatRecordBodySchema>;

const QuoteBodyPropsSchema = {
  chatId: ChatIdSchema.min(1).describe('会话ID'),
  chatItemDataId: z.string().min(1).max(256).meta({
    example: 'item_abc123',
    description: '对话消息 dataId'
  }),
  datasetDataIdList: z
    .array(z.string().min(1).max(256))
    .max(200)
    .meta({
      example: ['68ad85a7463006c963799a05'],
      description: '数据集数据 ID 列表'
    }),
  collectionIdList: z
    .array(z.string().min(1).max(256))
    .max(200)
    .meta({
      example: ['68ad85a7463006c963799a06'],
      description: '集合 ID 列表'
    })
};

export const GetQuoteBodyRawSchema = createOutLinkChatTargetInputSchema(QuoteBodyPropsSchema);
export const GetQuoteBodySchema = GetQuoteBodyRawSchema.transform(transformChatAuthTargetInput);
export type GetQuoteBodyType = z.infer<typeof GetQuoteBodyRawSchema>;
export type GetQuoteBodyRuntimeType = z.infer<typeof GetQuoteBodySchema>;

/* ============================================================================
 * API: 获取对话引用数据
 * Route: POST /api/core/chat/record/getQuote
 * Method: POST
 * Description: 获取指定对话消息的数据集引用列表
 * ============================================================================ */

const CollectionQuoteBodyPropsSchema = {
  chatId: ChatIdSchema.min(1).describe('会话 ID'),
  chatItemDataId: z.string().min(1).max(256).meta({
    example: 'item_abc123',
    description: '对话消息 dataId'
  }),
  collectionId: ObjectIdSchema.describe('集合 ID'),
  pageSize: z.number().int().min(1).max(30).default(20).describe('每页条数，默认 20，范围 [1, 30]'),
  anchor: z.number().optional().describe('当前锚点 chunkIndex'),
  initialId: z.string().optional().describe('初始定位数据 ID'),
  nextId: z.string().optional().describe('向后翻页的游标 ID'),
  prevId: z.string().optional().describe('向前翻页的游标 ID')
};

export const GetQuoteResponseSchema = z.array(DatasetCiteItemSchema);
export type GetQuoteResponseType = z.infer<typeof GetQuoteResponseSchema>;

/* ============================================================================
 * API: 获取集合分页引用数据
 * Route: POST /api/core/chat/record/getCollectionQuote
 * Method: POST
 * Description: 以链式分页方式获取指定集合的引用数据，支持前后翻页
 * ============================================================================ */

export const GetCollectionQuoteBodyRawSchema = createOutLinkChatTargetInputSchema(
  CollectionQuoteBodyPropsSchema
);
export const GetCollectionQuoteBodySchema = GetCollectionQuoteBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetCollectionQuoteBodyType = z.infer<typeof GetCollectionQuoteBodyRawSchema>;
export type GetCollectionQuoteBodyRuntimeType = z.infer<typeof GetCollectionQuoteBodySchema>;

export const GetCollectionQuoteResSchema = z.object({
  list: z.array(
    DatasetCiteItemSchema.extend({
      id: z.string().describe('数据 ID（alias _id）'),
      anchor: z.number().optional().describe('chunk 序号（alias index）')
    })
  ),
  hasMorePrev: z.boolean().describe('是否还有更多前置数据'),
  hasMoreNext: z.boolean().describe('是否还有更多后置数据')
});
export type GetCollectionQuoteResType = z.infer<typeof GetCollectionQuoteResSchema>;

/* ============================================================================
 * API: 按需代理拉取外部知识库引用原文
 * Route: POST /api/core/chat/record/getExternalQuoteSource
 * Method: POST
 * Description: 校验对话权限、全文可见性及当条消息引用白名单后，通过外部知识库插件按需拉取原文分块、纯文本或安全预览链接
 * Tags: ['Chat', 'Read']
 * ============================================================================ */

const ExternalQuoteSourceBodyPropsSchema = {
  chatId: ChatIdSchema.min(1).meta({ example: 'chat_abc123', description: '会话 ID' }),
  chatItemDataId: z.string().min(1).max(256).meta({
    example: 'item_abc123',
    description: '对话消息 dataId'
  }),
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '外部知识库 ID'
  }),
  documentId: z.string().trim().min(1).max(512).meta({
    example: 'doc-12345',
    description: '外部知识库远端文档 ID'
  }),
  quoteId: z.string().trim().min(1).max(256).optional().meta({
    example: 'ext-12345678-abcdef0123456789',
    description: '命中的外部引用分块 ID（用于定位与高亮）'
  }),
  page: z.number().int().min(1).default(1).meta({
    example: 1,
    description: '分页页码（从 1 开始）'
  }),
  pageSize: z.number().int().min(1).max(50).default(20).meta({
    example: 20,
    description: '每页分块数，默认 20，范围 [1, 50]'
  })
};

export const GetExternalQuoteSourceBodyRawSchema = createOutLinkChatTargetInputSchema(
  ExternalQuoteSourceBodyPropsSchema
);
export const GetExternalQuoteSourceBodySchema = GetExternalQuoteSourceBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetExternalQuoteSourceBodyType = z.infer<typeof GetExternalQuoteSourceBodyRawSchema>;

const ExternalQuoteSourcePreviewChunkSchema = z.object({
  id: z.string().optional().meta({ description: '远端分块 ID（用于命中高亮定位）' }),
  content: z.string().meta({ description: '分块正文内容' }),
  chunkIndex: z.number().int().optional().meta({ description: '分块序号' }),
  title: z.string().optional().meta({ description: '分块标题' })
});

const ExternalQuoteSourceMimeTypeSchema = strictEnum(['text/plain', 'text/markdown'] as const, {
  reason: '外部原文纯文本预览仅支持明确声明的文本或 Markdown MIME 类型'
});

export const GetExternalQuoteSourceResponseSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('chunks'),
      documentId: z.string().meta({ description: '远端文档 ID' }),
      title: z.string().optional().meta({ description: '文档标题' }),
      sourceUrl: z.string().optional().meta({ description: '安全的 http/https 原文链接' }),
      chunks: z
        .array(ExternalQuoteSourcePreviewChunkSchema)
        .meta({ description: '分页原文分块列表' }),
      total: z.number().int().optional().meta({ description: '总分块数' }),
      page: z.number().int().optional().meta({ description: '当前页码' }),
      pageSize: z.number().int().optional().meta({ description: '每页分块数' }),
      hasMore: z.boolean().optional().meta({ description: '是否还有下一页' })
    }),
    z.object({
      kind: z.literal('text'),
      documentId: z.string().meta({ description: '远端文档 ID' }),
      title: z.string().optional().meta({ description: '文档标题' }),
      sourceUrl: z.string().optional().meta({ description: '安全的 http/https 原文链接' }),
      content: z.string().meta({ description: '原文纯文本或 Markdown 内容' }),
      mimeType: ExternalQuoteSourceMimeTypeSchema.optional().meta({ description: '文本 MIME 类型' })
    }),
    z.object({
      kind: z.literal('url'),
      documentId: z.string().meta({ description: '远端文档 ID' }),
      title: z.string().optional().meta({ description: '文档标题' }),
      url: z.string().meta({ description: '安全的 http/https 原文预览链接' })
    })
  ])
  .meta({ description: '经服务端白名单裁剪后的外部知识库原文预览响应' });
export type GetExternalQuoteSourceResponseType = z.infer<
  typeof GetExternalQuoteSourceResponseSchema
>;

/* ============================================================================
 * API: 按需透传读取外部知识库单个或多个命中分块正文
 * Route: POST /api/core/chat/record/getExternalQuoteChunks
 * Method: POST
 * Description: 校验对话权限与消息实际引用白名单后，由服务端按 quoteId 还原远端分块身份并直接透传外部知识库插件 getChunks 批量返回正文（无服务端缓存）
 * Tags: ['Chat', 'Read']
 * ============================================================================ */

const ExternalQuoteChunksBodyPropsSchema = {
  chatId: ChatIdSchema.min(1).meta({ example: 'chat_abc123', description: '会话 ID' }),
  chatItemDataId: z.string().min(1).max(256).meta({
    example: 'item_abc123',
    description: '对话消息 dataId'
  }),
  quoteIds: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(MAX_EXTERNAL_QUOTE_CHUNKS)
    .meta({
      example: ['ext-12345678-abcdef0123456789'],
      description: `要按需读取正文的外部引用分块 ID 列表（1～${MAX_EXTERNAL_QUOTE_CHUNKS} 条）`
    })
};

export const GetExternalQuoteChunksBodyRawSchema = createOutLinkChatTargetInputSchema(
  ExternalQuoteChunksBodyPropsSchema
);
export const GetExternalQuoteChunksBodySchema = GetExternalQuoteChunksBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetExternalQuoteChunksBodyType = z.infer<typeof GetExternalQuoteChunksBodyRawSchema>;

const ExternalQuoteChunkStatusSchema = strictEnum(
  ['ok', 'unsupported', 'not_found', 'unavailable', 'error'] as const,
  {
    reason: '外部知识库分块透传结果状态决定前端展示策略，不可静默降级'
  }
);

const ExternalQuoteChunkItemSchema = z.object({
  quoteId: z.string().meta({
    example: 'ext-12345678-abcdef0123456789',
    description: '引用分块 ID'
  }),
  status: ExternalQuoteChunkStatusSchema.meta({
    example: 'ok',
    description: '分块透传读取结果状态'
  }),
  q: z.string().optional().meta({
    example: '差旅报销需在出差返程后 15 个自然日内提交。',
    description: '分块正文内容（status=ok 时返回）'
  }),
  title: z.string().optional().meta({ example: '第三章 报销时限', description: '分块标题' }),
  chunkIndex: z.number().int().optional().meta({ example: 1, description: '分块序号' }),
  sourceName: z.string().optional().meta({ example: '差旅制度.pdf', description: '来源文档名称' })
});
export type ExternalQuoteChunkItemType = z.infer<typeof ExternalQuoteChunkItemSchema>;

export const GetExternalQuoteChunksResponseSchema = z
  .object({
    items: z.array(ExternalQuoteChunkItemSchema).meta({ description: '按请求顺序返回的分块结果' })
  })
  .meta({ description: '外部知识库分块按需透传读取响应' });
export type GetExternalQuoteChunksResponseType = z.infer<
  typeof GetExternalQuoteChunksResponseSchema
>;

/* ============================================================================
 * API: 获取对话引用集合轻量音视频时间轴
 * Route: POST /api/core/chat/record/getCollectionMediaTimeline
 * Method: POST
 * Description: 在 showFullText=true 鉴权范围内返回音视频集合的轻量时间轴投影，解耦进度条加载与正文分页
 * Tags: ['ChatRecord', 'Read']
 * ============================================================================ */
const CollectionMediaTimelineBodyPropsSchema = {
  chatId: ChatIdSchema.min(1).describe('会话 ID'),
  chatItemDataId: z.string().min(1).max(256).meta({
    example: 'item_abc123',
    description: '对话消息 dataId'
  }),
  collectionId: ObjectIdSchema.describe('集合 ID')
};

export const GetCollectionMediaTimelineBodyRawSchema = createOutLinkChatTargetInputSchema(
  CollectionMediaTimelineBodyPropsSchema
);
export const GetCollectionMediaTimelineBodySchema =
  GetCollectionMediaTimelineBodyRawSchema.transform(transformChatAuthTargetInput);
export type GetCollectionMediaTimelineBodyType = z.infer<
  typeof GetCollectionMediaTimelineBodyRawSchema
>;
export type GetCollectionMediaTimelineResType = GetDatasetDataMediaTimelineResponse;

/* ============================================================================
 * API: 分页获取对话
 * Route: POST /api/core/chat/record/getPaginationRecords
 * Method: POST
 * Description: 分页获取指定会话的对话，支持多种鉴权模式
 * ============================================================================ */

const GetRecordPropsSchema = {
  chatId: ChatIdSchema.optional().meta({ example: 'chat123', description: '会话 ID' }),
  loadCustomFeedbacks: z.boolean().optional().meta({
    example: false,
    description: '是否加载自定义反馈'
  }),
  type: GetRecordTypeSchema.optional().meta({
    example: GetChatTypeEnum.normal,
    description: '获取类型，影响数据过滤规则'
  }),
  includeDeleted: z.boolean().optional().meta({
    example: false,
    description: '是否包含已删除的记录'
  }),
  responseDetailMode: ResponseDetailModeSchema.optional().meta({
    example: 'preview',
    description:
      '响应详情模式：preview 仅返回轻量摘要（前端按需调用 getResData 懒加载）；full 返回完整 responseData（插件旧 OpenAPI 默认兼容行为）'
  })
};
export const GetPaginationRecordsBodyRawSchema =
  createPaginatedChatTargetInputSchema(GetRecordPropsSchema);
export const GetPaginationRecordsBodySchema = GetPaginationRecordsBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetPaginationRecordsBodyType = z.infer<typeof GetPaginationRecordsBodyRawSchema>;
export type GetPaginationRecordsBodyRuntimeType = z.infer<typeof GetPaginationRecordsBodySchema>;

export const GetPaginationRecordsResponseSchema = z.object({
  list: z.array(z.any()).meta({ items: OpenObjectOpenApiMeta, description: '对话列表' }),
  total: z.number().int().nonnegative().meta({ example: 10, description: '总数' })
});
export type GetPaginationRecordsResponseType = z.infer<typeof GetPaginationRecordsResponseSchema>;

/* ============================================================================
 * API: 获取对话（v2）
 * Route: POST /api/core/chat/record/getRecords_v2
 * Method: POST
 * Description: 获取对话（v2）
 * ============================================================================ */
const GetRecordsV2TargetBodySchema = createOutLinkChatTargetInputSchema({
  role: z.never().optional(),
  ...GetRecordPropsSchema
});

export const GetRecordsV2BodyRawSchema = GetRecordsV2TargetBodySchema.and(
  LinkedPaginationSchema({
    pageSize: PaginationPageSizeSchema.meta({
      description: '每页参考消息条数，默认 20，最多 500；为补齐轮次边界，实际返回条数可能略超'
    })
  })
).meta({
  // role 属于服务端推导字段，公开请求与 OpenAPI 都不允许客户端覆盖。
  not: { required: ['role'] }
});
export const GetRecordsV2BodySchema = GetRecordsV2BodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetRecordsV2BodyType = z.input<typeof GetRecordsV2BodyRawSchema>;
export type GetRecordsV2BodyRuntimeType = z.infer<typeof GetRecordsV2BodySchema>;
const ChatRecordListItemShape = {
  ...ResponseTagItemSchema.shape,
  _id: ObjectIdSchema.optional(),
  dataId: z
    .string()
    .meta({ description: '聊天业务标识，用于消息详情、反馈及轮次关联，推荐使用此字段' }),
  id: z
    .string()
    .optional()
    .meta({ deprecated: true, description: '兼容旧客户端的 dataId 别名；已弃用，请使用 dataId' }),
  time: z.coerce.date().optional()
};
// 各角色直接扩展展示字段并保留额外元数据，让附件转换只执行一次，避免 intersection 合并原值时冲突；
// 出站 interactive 使用公开 ClientInteractiveCardSchema，彻底剥离服务端内部持久化字段（如 parentToolCallId）。
const ChatRecordListItemSchema = z.union([
  UserChatItemReadSchema.extend(ChatRecordListItemShape).loose(),
  SystemChatItemSchema.extend(ChatRecordListItemShape).loose(),
  ClientAIChatItemReadSchema.extend(ChatRecordListItemShape).loose()
]);

export const GetRecordsV2ResponseSchema = LinkedListResponseSchema(ClientChatItemMiniSchema)
  .omit({ list: true })
  .extend({
    list: z
      .array(ChatRecordListItemSchema)
      .meta({ description: '聊天记录列表，业务标识使用 dataId' }),
    total: z.int(),
    prevCursor: z.string().nullable().meta({
      description:
        '向前翻页的 dataId，直接传入 prevId，服务端以 Human 定位轮次起点；无前页或当前列表为空时为 null'
    }),
    nextCursor: z.string().nullable().meta({
      description:
        '向后翻页的 dataId，直接传入 nextId，服务端以 AI 定位轮次终点；无后页或当前列表为空时为 null'
    })
  });
export type GetRecordsV2ResponseType = z.infer<typeof GetRecordsV2ResponseSchema>;

/* ============================================================================
 * API: 获取语音合成
 * Route: POST /api/core/chat/record/getSpeech
 * Method: POST
 * Description: 将文本转换为语音，返回二进制音频数据流
 * ============================================================================ */

export const GetChatSpeechBodySchema = createOutLinkChatTargetInputSchema({
  chatId: ChatIdSchema.min(1).optional().describe('已有会话 ID；传入时同时校验会话归属'),
  ttsConfig: AppTTSConfigInputSchema.meta({ description: 'TTS 配置' }),
  input: z.string().meta({ example: '你好，世界', description: '要转换的文本内容' })
}).transform(transformChatAuthTargetInput);
export type GetChatSpeechBodyType = z.infer<typeof GetChatSpeechBodySchema>;

/* ============================================================================
 * API: 语音转文字
 * Route: POST /api/v1/audio/transcriptions
 * Method: POST
 * Description: 将 multipart 表单里的音频转换为文本
 * ============================================================================ */

const AudioTranscriptionsProps = {
  chatId: ChatIdSchema.min(1).describe('会话 ID')
};
export const AudioTranscriptionsDataRawSchema =
  createChatSourceInputSchema(AudioTranscriptionsProps);
export const AudioTranscriptionsDataSchema =
  AudioTranscriptionsDataRawSchema.transform(transformChatSourceInput);

export type AudioTranscriptionsDataType = z.infer<typeof AudioTranscriptionsDataRawSchema>;
export type AudioTranscriptionsDataRuntimeType = z.infer<typeof AudioTranscriptionsDataSchema>;

export const AudioTranscriptionsFormRawSchema = z.object({
  file: z.string().meta({ format: 'binary', description: '上传的音频文件（二进制）' }),
  data: AudioTranscriptionsDataRawSchema.meta({
    description: '语音识别参数（JSON 序列化后传入）'
  })
});
export type AudioTranscriptionsFormType = z.infer<typeof AudioTranscriptionsFormRawSchema>;

/* ============================================================================
 * API: 获取子 Agent 执行步骤记录
 * Route: GET /api/core/chat/subagent/items
 * Method: GET
 * Description: 按根会话权限懒加载指定子 Agent 单轮执行步骤
 * Tags: ['Chat', 'Read']
 * ============================================================================ */

export const GetSubAgentItemsQueryRawSchema = createOutLinkChatTargetQuerySchema({
  chatId: ChatIdSchema.min(1).meta({
    example: 'chat123',
    description: '根会话 ID'
  }),
  subSessionId: EntityIdStringSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '子 Agent 会话 ID（subAgentRef.subSessionId）'
  }),
  runSeq: IntSchema.min(1).meta({
    example: 1,
    description: '本次工具调用对应的子 Agent 运行轮次号'
  })
});
export const GetSubAgentItemsQuerySchema = GetSubAgentItemsQueryRawSchema.transform(
  transformChatAuthTargetInput
);
export type GetSubAgentItemsQueryType = z.infer<typeof GetSubAgentItemsQueryRawSchema>;

export const GetSubAgentItemsResponseSchema = z.array(ClientAIChatItemValueSchema).meta({
  description: '指定子 Agent 运行轮次的 AI 执行步骤列表'
});
export type GetSubAgentItemsResponseType = z.infer<typeof GetSubAgentItemsResponseSchema>;
