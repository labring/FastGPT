import {
  FlowNodeOutputItemTypeSchema,
  type FlowNodeInputItemType,
  type FlowNodeOutputItemType
} from '../type/io';
import type { StoreNodeItemType } from '../type/node';
import { ClassifyQuestionAgentItemSchema } from '../template/system/classifyQuestion/type';
import { ReadFileNodeResponseSchema } from '../template/system/readFiles/type';
import { CompletionFinishReasonSchema } from '../../ai/llm/type';
import {
  DatasetSearchModeReadSchema,
  SearchDataResponseQuoteListItemSchema
} from '../../dataset/type';
import { ChatRoleEnum } from '../../chat/constants';
import { NodeModerationRecordSchema } from '../../plugin/moderation/type';
import z from 'zod';
import { optionalFallbackEnum, requiredFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { JsonValueOpenApiMeta, OpenObjectOpenApiMeta } from '../../../common/zod/openapi';
import type { JSONSchemaInputType } from '../../app/jsonschema';
import type { AppResource } from '../../app/type';

const AGENT_PLAN_NODE_STATUS_VALUES = ['set_plan', 'update_plan', 'ask_question'] as const;

/** Agent 计划节点运行状态写契约：持久化写入边界严格拒绝未登记状态。 */
export const AgentPlanNodeStatusWriteSchema = strictEnum(AGENT_PLAN_NODE_STATUS_VALUES, {
  reason: 'Agent 计划节点运行状态写契约强校验，拒绝未登记状态写入'
});

/** Agent 计划节点运行状态读契约：历史或跨版本未知状态安全降级为 undefined。 */
export const AgentPlanNodeStatusReadSchema = optionalFallbackEnum(AGENT_PLAN_NODE_STATUS_VALUES);

const HistoryPreviewRoleWriteSchema = strictEnum(ChatRoleEnum, {
  reason: '上下文预览消息角色写契约强校验，拒绝未登记角色写入'
});

/** 上下文预览消息角色读契约：保留必填语义，仅将非空未知角色字符串降级为 unknown。 */
export const HistoryPreviewRoleReadSchema = requiredFallbackEnum(ChatRoleEnum);

export const DispatchHistoryPreviewItemWriteSchema = z.object({
  obj: HistoryPreviewRoleWriteSchema,
  value: z.string()
});

export const DispatchHistoryPreviewItemReadSchema = z.object({
  obj: HistoryPreviewRoleReadSchema,
  value: z.string()
});
export type DispatchHistoryPreviewItemType = z.infer<typeof DispatchHistoryPreviewItemReadSchema>;

/**
 * 上下文预览列表读边界（DAL 与客户端共用单一可信源）：
 * 逐项经 `DispatchHistoryPreviewItemReadSchema` 校验，仅丢弃 `null`/非对象/空角色等结构损坏项，
 * 保留合法项与非空未知角色（降级为 `unknown`）。
 */
export const DispatchHistoryPreviewListReadSchema = z
  .array(DispatchHistoryPreviewItemReadSchema.optional().catch(undefined))
  .transform((items) =>
    items.filter((item): item is DispatchHistoryPreviewItemType => item !== undefined)
  )
  .optional()
  .catch(undefined);

/* node props */
export type RuntimeNodeItemType = {
  nodeId: StoreNodeItemType['nodeId'];
  /** 容器归属用于在运行态解析祖先容器输入引用和其上游来源。 */
  parentNodeId?: string;
  name: StoreNodeItemType['name'];
  avatar?: StoreNodeItemType['avatar'];
  intro?: StoreNodeItemType['intro'];
  metadataLocale?: StoreNodeItemType['metadataLocale'];
  flowNodeType: StoreNodeItemType['flowNodeType'];
  showStatus?: StoreNodeItemType['showStatus'];
  isEntry?: boolean;
  version?: string;

  /** 调试请求中 true 为手填字面值，false 为文档引用，省略时兼容旧客户端。 */
  inputs: (FlowNodeInputItemType & { debugValueOverride?: boolean })[];
  outputs: FlowNodeOutputItemType[];

  pluginId?: string; // workflow id / plugin id

  // Tool
  toolConfig?: StoreNodeItemType['toolConfig'];
  jsonSchema?: JSONSchemaInputType;

  // catch error
  catchError?: boolean;
};

const RuntimeCollectionFilterMatchSchema = z.object({
  logic: requiredFallbackEnum(['AND', 'OR']),
  mode: z.literal('auto').optional(),
  filterTime: z.number().optional(),
  conditions: z.array(
    z.object({
      field: z.string().optional(),
      tag: z.string().optional(),
      tagType: z.string().optional(),
      op: z.string().optional(),
      valueMode: optionalFallbackEnum(['input', 'reference']),
      value: z
        .unknown()
        .optional()
        .meta({
          description: '筛选值',
          ...JsonValueOpenApiMeta
        })
    })
  )
});

export const CompressTextAgentResponseSchema = z.object({
  inputTokens: z.number().meta({ description: '输入 token' }),
  cacheReadTokens: z.number().optional().meta({ description: '输入中缓存读取 token' }),
  cacheCreationTokens: z.number().optional().meta({ description: '输入中缓存创建 token' }),
  outputTokens: z.number().meta({ description: '输出 token' }),
  totalPoints: z.number().meta({ description: '总积分' })
});
export type CompressTextAgentResponseType = z.infer<typeof CompressTextAgentResponseSchema>;

// 知识库未 schema 改造，这里用不了
export const DispatchNodeResponseSchema = z
  .object({
    collectionFilterMatch: RuntimeCollectionFilterMatchSchema.optional(),
    // common
    moduleLogo: z.string().optional().meta({ description: '模块 logo' }),
    moduleNameArgs: z
      .record(z.string(), z.any())
      .optional()
      .meta({ description: '模块名 i18n 插值参数' }),
    runningTime: z.number().optional().meta({ description: '运行时间: 秒' }),
    firstTokenTime: z.number().optional().meta({ description: '首 token 响应时间: 秒' }),
    query: z.string().optional().meta({ description: '查询语句' }),
    textOutput: z.string().optional().meta({ description: '文本输出' }),

    llmRequestIds: z.array(z.string()).optional().meta({ description: 'LLM 请求追踪 ID 列表' }),
    agentPlanStatus: AgentPlanNodeStatusReadSchema.meta({
      description: 'Agent 计划节点状态'
    }),
    agentPlanResult: z.string().optional().meta({ description: 'Agent 计划操作结果' }),

    error: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .meta({ description: '错误信息' }),
    errorText: z.string().optional().meta({ description: '错误文本' }), // Just show
    errorCaptured: z.boolean().optional().meta({ description: '错误已被 catch 分支捕获' }),
    isToolCall: z.boolean().optional().meta({
      description: '工具节点是否由模型工具调用调度；false 表示工作流直接执行，缺省兼容历史响应'
    }),
    moderationRecords: z.array(NodeModerationRecordSchema).optional().meta({
      description: '节点内容审核拦截记录（仅应用写权限可见）'
    }),

    customInputs: z.record(z.string(), z.any()).optional().meta({ description: '自定义输入' }),
    customOutputs: z.record(z.string(), z.any()).optional().meta({ description: '自定义输出' }),
    nodeInputs: z.record(z.string(), z.any()).optional().meta({ description: '节点输入' }),
    nodeOutputs: z.record(z.string(), z.any()).optional().meta({ description: '节点输出' }),
    mergeSignId: z.string().optional().meta({ description: '旧版合并签名 ID', deprecated: true }),
    parentId: z.string().optional().meta({ description: '父节点响应实例 ID' }),

    // bill
    tokens: z.number().optional().meta({ description: '总 token' }),
    inputTokens: z.number().optional().meta({ description: '输入 token' }),
    outputTokens: z.number().optional().meta({ description: '输出 token' }),
    cacheReadTokens: z.number().optional().meta({ description: '输入中缓存读取 token' }),
    cacheCreationTokens: z.number().optional().meta({ description: '输入中缓存创建 token' }),
    modelId: z.string().optional().meta({ description: '模型 ID' }),
    model: z.string().optional().meta({ description: '旧模型标识', deprecated: true }),
    contextTotalLen: z.number().optional().meta({ description: '上下文总长度' }),
    totalPoints: z.number().optional().meta({ description: '总积分' }),
    childResponseCount: z.number().optional().meta({ description: '子节点响应数量' }),

    // LLM chat
    temperature: z.number().optional().meta({ description: '温度' }),
    maxToken: z.number().optional().meta({ description: '最大 token' }),
    quoteList: z
      .array(SearchDataResponseQuoteListItemSchema)
      .optional()
      .meta({ description: '知识库引用列表' }),
    reasoningText: z.string().optional().meta({ description: '思考文本' }),
    /** @deprecated 已停止后端新写入（排障改由 llmRequestIds 替代）；仅保留历史反序列化与回看兼容。 */
    historyPreview: z
      .array(DispatchHistoryPreviewItemReadSchema)
      .optional()
      .meta({ description: '上下文预览', deprecated: true }), // completion context array. history will slice
    finishReason: CompletionFinishReasonSchema.optional(),

    // dataset search
    embeddingModel: z.string().optional().meta({ description: '嵌入模型' }),
    embeddingTokens: z.number().optional().meta({ description: '嵌入 token' }),
    similarity: z.number().optional().meta({ description: '相似度' }),
    limit: z.number().optional().meta({ description: '限制' }),
    searchMode: DatasetSearchModeReadSchema.optional().meta({ description: '搜索模式' }),
    embeddingWeight: z.number().optional().meta({ description: '嵌入权重' }),
    datasetQueries: z.array(z.string()).optional().meta({ description: '检索词' }),

    rerankModel: z.string().optional().meta({ description: '重排模型' }),
    rerankWeight: z.number().optional().meta({ description: '重排权重' }),
    reRankInputTokens: z.number().optional().meta({ description: '重排输入 token' }),
    searchUsingReRank: z.boolean().optional().meta({ description: '使用重排' }),
    retrievalResults: z
      .array(SearchDataResponseQuoteListItemSchema)
      .optional()
      .meta({ description: '融合候选集（去重/过滤前），仅重排开启时记录' }),

    // dataset concat
    concatLength: z.number().optional(),

    // cq
    cqList: z
      .array(ClassifyQuestionAgentItemSchema)
      .optional()
      .meta({ description: '分类问题列表' }),
    cqResult: z.string().optional().meta({ description: '分类结果' }),

    // content extract
    extractDescription: z.string().optional().meta({ description: '提取描述' }),
    extractResult: z.record(z.string(), z.any()).optional().meta({ description: '提取结果' }),

    // http
    params: z.record(z.string(), z.any()).optional().meta({ description: '请求参数' }),
    body: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .meta({ description: '请求体' }),
    headers: z.record(z.string(), z.any()).optional().meta({ description: '请求头' }),
    httpResult: z.record(z.string(), z.any()).optional().meta({ description: '请求结果' }),
    httpErrorResult: z.record(z.string(), z.any()).optional().meta({ description: '请求失败结果' }),

    // Tool
    toolInput: z.record(z.string(), z.any()).optional().meta({ description: '工具输入' }),
    pluginOutput: z.record(z.string(), z.any()).optional().meta({ description: '插件输出' }),
    pluginDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: '插件执行详情（递归节点响应）'
    }),
    toolParamsResult: z
      .record(z.string(), z.any())
      .optional()
      .meta({ description: '工具参数结果' }),
    toolRes: z
      .any()
      .optional()
      .meta({ ...JsonValueOpenApiMeta, description: '工具响应' }),

    // if-else
    ifElseResult: z.string().optional().meta({ description: '判断器结果' }),

    // tool call
    toolCallInputTokens: z.number().optional().meta({ description: '工具调用输入 token' }),
    toolCallOutputTokens: z.number().optional().meta({ description: '工具调用输出 token' }),
    toolDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: '工具执行详情（递归节点响应）'
    }),
    toolStop: z.boolean().optional(),

    // Agent call
    stepQuery: z.string().optional().meta({ description: '步骤查询' }),

    // Compress chunk
    compressTextAgent: CompressTextAgentResponseSchema.optional().meta({
      description: '压缩文本Agent'
    }),

    // code
    codeLog: z.string().optional().meta({ description: '代码日志' }),

    // read files
    readFilesResult: z.string().optional().meta({ description: '文件读取结果' }),
    readFiles: ReadFileNodeResponseSchema.optional(),

    // user select
    userSelectResult: z.string().optional().meta({ description: '用户选择结果' }),
    // form input
    formInputResult: z.record(z.string(), z.any()).optional().meta({ description: '表单输入结果' }),

    // update var
    updateVarResult: z
      .array(z.any())
      .optional()
      .meta({ items: JsonValueOpenApiMeta, description: '更新变量结果' }),

    // loop
    loopResult: z
      .array(z.any())
      .optional()
      .meta({ items: JsonValueOpenApiMeta, description: '循环结果' }),
    loopInput: z
      .array(z.any())
      .optional()
      .meta({ items: JsonValueOpenApiMeta, description: '循环输入' }),
    loopDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: '循环详情（递归节点响应）'
    }),
    loopInputValue: z
      .any()
      .optional()
      .meta({ ...JsonValueOpenApiMeta, description: '循环输入值' }),
    loopOutputValue: z
      .any()
      .optional()
      .meta({ ...JsonValueOpenApiMeta, description: '循环输出值' }),

    // parallel run
    parallelInput: z
      .array(z.any())
      .optional()
      .meta({ items: JsonValueOpenApiMeta, description: '并行输入' }),
    parallelResult: z
      .array(z.any())
      .optional()
      .meta({ items: JsonValueOpenApiMeta, description: '并行结果' }),
    parallelRunDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: '各任务执行摘要（成功/失败状态）'
    }),
    parallelDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: '成功任务子工作流完整响应列表',
      deprecated: true
    }),

    // loopRun
    loopRunInput: z
      .any()
      .optional()
      .meta({ ...JsonValueOpenApiMeta, description: 'loopRun 循环输入（数组或条件模式标记）' }),
    loopRunIterations: z.number().optional().meta({ description: 'loopRun 实际执行轮数' }),
    loopRunHistory: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: 'loopRun 每轮快照'
    }),
    loopRunDetail: z.array(z.any()).optional().meta({
      items: OpenObjectOpenApiMeta,
      description: 'loopRun 各轮子工作流节点响应聚合',
      deprecated: true
    }),
    childrenResponses: z
      .array(z.any())
      .optional()
      .meta({ items: OpenObjectOpenApiMeta, description: '子节点响应' }),

    // Tools
    toolId: z.string().optional().meta({ description: '工具 ID' }),

    extensionModel: z.string().optional().meta({ description: '扩展模型', deprecated: true }),
    extensionResult: z.string().optional().meta({ description: '扩展结果', deprecated: true }),
    extensionTokens: z.number().optional().meta({ description: '扩展 token', deprecated: true })
  })
  .meta({ description: '节点响应' });

type Tmp_DispatchNodeResponseType = z.infer<typeof DispatchNodeResponseSchema>;
export type DispatchNodeResponseType = Omit<
  Tmp_DispatchNodeResponseType,
  | 'childrenResponses'
  | 'loopDetail'
  | 'loopRunDetail'
  | 'parallelDetail'
  | 'pluginDetail'
  | 'toolDetail'
> & {
  childrenResponses?: DispatchNodeResponseType[];
  loopDetail?: DispatchNodeResponseType[];
  loopRunDetail?: DispatchNodeResponseType[];
  parallelDetail?: DispatchNodeResponseType[];
  pluginDetail?: DispatchNodeResponseType[];
  toolDetail?: DispatchNodeResponseType[];
};

/* ---------- node outputs ------------ */
export const NodeOutputItemSchema = z.object({
  nodeId: z.string(),
  // 快照用于续跑恢复，键名必须与节点定义一致，包含用户自定义输出。
  key: FlowNodeOutputItemTypeSchema.shape.key,
  value: z.any().meta({ ...JsonValueOpenApiMeta, description: '节点输出值' })
});
export type NodeOutputItemType = z.infer<typeof NodeOutputItemSchema>;

export type WorkflowResourceContext = {
  teamId?: string;
  /** 保留 root 在同团队内的资源 ACL 旁路；不能绕过 teamId 归属检查。 */
  isRoot: boolean;
  resourceMap: Map<string, AppResource>;
};
