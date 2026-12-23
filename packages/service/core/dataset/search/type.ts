import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  RerankModelDataType,
  AIModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  SearchDataResponseItemType,
  DatasetSchemaType
} from '@fastgpt/global/core/dataset/type';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { DatasetSearchParams } from '@fastgpt/global/core/dataset/search/type';

export type DatasetSearchActor = { teamId: string; tmbId: string; isRoot: boolean };

/** 由可信调用方声明，不能从公开搜索请求中读取。 */
export type DatasetSearchCapabilities = { metadataFilter: boolean };

export type DatasetSearchDataset = Pick<
  DatasetSchemaType,
  '_id' | 'teamId' | 'name' | 'type' | 'vectorModelId' | 'vectorModel' | 'vlmModelId' | 'vlmModel'
>;

/** 搜索只使用解析后的模型，不依赖模型目录、缓存或权限实现。 */
export type DatasetSearchModels = {
  /** 与输入知识库保持相同顺序，每个知识库必须恰好对应一个模型。 */
  embeddings: EmbeddingModelDataType[];
  rerank?: RerankModelDataType;
  queryExtension?: LLMModelDataType;
  imageCaption?: LLMModelDataType;
};

/** 基础设施端口：实现必须遵守读取权限、图片归属及集合过滤约定。 */
export type DatasetSearchRuntime = {
  permissions: {
    loadReadableDataset: (props: {
      actor: DatasetSearchActor;
      datasetId: string;
    }) => Promise<DatasetSearchDataset>;
    resolveReadableCollectionIds: (props: {
      actor: DatasetSearchActor;
      datasetIds: string[];
    }) => Promise<string[] | undefined>;
  };
  resolveModels: (props: {
    actor: DatasetSearchActor;
    datasets: DatasetSearchDataset[];
    rerank: NonNullable<DatasetSearchParams['rerank']>;
    queryExtension: DatasetSearchParams['queryExtension'];
    /** 跨模型检索且未显式关闭重排时，允许尝试解析可选系统默认重排模型（不可用时优雅降级为 undefined）。 */
    allowAutoRerank?: boolean;
  }) => Promise<DatasetSearchModels>;
  images: {
    isAuthorizedKey: (props: { key: string; teamId: string }) => boolean;
    createQueryUrl: (props: { key: string }) => Promise<string>;
  };
  recall: (props: DefaultSearchDatasetDataProps) => Promise<SearchDatasetDataResponse>;
};

export type DatasetSearchUsage = {
  datasetName?: string;
  datasetId?: string;
  items: Array<{
    phase: 'embedding' | 'rerank' | 'queryExtension' | 'queryExtensionEmbedding' | 'imageCaption';
    model: AIModelDataType;
    inputTokens: number;
    outputTokens?: number;
    calls?: ModelCallUsage[];
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    usedUserOpenAIKey: boolean;
  }>;
};

export type DatasetSearchEvent = {
  datasets: Pick<DatasetSchemaType, '_id' | 'name' | 'type'>[];
  resultCount: number;
  durationMs: number;
};

export type DatasetSearchProps = {
  /** 入口按各自协议完成校验与默认值补齐，领域层不叠加新 HTTP 协议的范围约束。 */
  params: DatasetSearchParams;
  context: {
    actor: DatasetSearchActor;
    capabilities: DatasetSearchCapabilities;
    histories?: ChatItemMiniType[];
    userKey?: OpenaiAccountType;
  };
  deps: DatasetSearchRuntime & {
    beforeSearch: () => Promise<void>;
    onUsage: (usage: DatasetSearchUsage) => Promise<void>;
    onSearched?: (event: DatasetSearchEvent) => Promise<void>;
  };
};

/** 目标知识库与其已校验 Embedding 模型的对应项，用于按向量模型分组并行召回。 */
export type DatasetSearchModelTarget = {
  datasetId: string;
  model: EmbeddingModelDataType;
};

/** 单个 Embedding 模型的实际检索消耗，用于多模型联合检索精确分账。 */
export type DatasetSearchEmbeddingUsage = {
  model: EmbeddingModelDataType;
  inputTokens: number;
};

export type SearchDatasetDataProps = {
  histories: ChatItemMiniType[];
  teamId: string;
  uid?: string;
  tmbId?: string;
  model: EmbeddingModelDataType;
  vlmModel?: LLMModelDataType;
  datasetIds: string[];
  /** 多 Embedding 模型联合检索时，按知识库指定各自的已校验 Embedding 模型；缺省时全部沿用 `model`。 */
  datasetModels?: DatasetSearchModelTarget[];
  reRankQuery: string;
  // 工作流入口归一化后的文本 query。
  textQueries: string[];
  /**
   * 用户原始问题（未经 LLM 改写/同义词标准化），可选。
   * 仅用于同义词映射装饰：Agent 链路的检索词是 LLM 生成的，往往已把「枕瓜」改写成
   * 标准词「冬瓜」，别名不在检索查询里；装饰层需要原始问题才能把「问题里的原词 →
   * 标准词」对齐到命中分块。不参与召回与重排。
   */
  rawQueries?: string[];
  // 工作流入口归一化后的图片 query。
  imageQueries?: string[];
  // 外部 OpenAI 账号。默认召回里的辅助 LLM 请求需要沿用它来保持计费一致。
  userKey?: OpenaiAccountType;

  [NodeInputKeyEnum.datasetSimilarity]?: number; // min distance
  [NodeInputKeyEnum.datasetMaxTokens]: number; // max Token limit
  /** 按条数截断时优先使用 topk，不执行 token 计数或预算过滤；旧入口不传。 */
  topk?: number;
  [NodeInputKeyEnum.datasetSearchMode]?: DatasetSearchModeEnum;
  [NodeInputKeyEnum.datasetSearchEmbeddingWeight]?: number;

  [NodeInputKeyEnum.datasetSearchUsingReRank]?: boolean;
  /** 标识本次重排是由跨 Embedding 检索自动触发（而非用户显式开启）；自动重排一律跳过原向量余弦 similarity 阈值过滤。 */
  isAutoReRank?: boolean;
  [NodeInputKeyEnum.datasetSearchRerankModel]?: RerankModelDataType;
  [NodeInputKeyEnum.datasetSearchRerankWeight]?: number;
  [NodeInputKeyEnum.datasetSearchRerankCandidateNum]?: number;

  /*
    {
      tags: {
        $and: ["str1","str2"],
        $or: ["str1","str2",null] null means no tags
      },
      createTime: {
        $gte: 'xx',
        $lte: 'xxx'
      }
    }
  */
  collectionFilterMatch?: string;

  /** 调用方显式声明元数据筛选能力，底层不读取商业版本全局开关。 */
  metadataFilterEnabled: boolean;

  // Collection 级权限可读 file collection ID 列表（检索权限过滤）。
  // undefined = 无需 collection 级过滤（短路 / 全部可读）；空数组 = 无可读集合（直接空结果）。
  // 由检索入口经 resolveReadableCollectionIds 解析后传入，与 metadata 过滤条件取交集。
  readableCollectionIdList?: string[];
  stopSignal?: AbortSignal;
};

export type SearchDatasetDataResponse = {
  searchRes: SearchDataResponseItemType[];
  embeddingTokens: number;
  /** 按 Embedding 模型维度的精确用量拆分；兼容保留 `embeddingTokens` 作为所有模型用量总和。 */
  embeddingUsages?: DatasetSearchEmbeddingUsage[];
  reRankInputTokens: number;
  searchMode: `${DatasetSearchModeEnum}`;
  limit: number;
  similarity: number;
  usingReRank: boolean;
  usingSimilarityFilter: boolean;

  /** 重排前的文本召回候选集快照，仅用于日志详情对比召回与重排。
   *  取自重排前的 textRecallResults（不含图片侧召回），仅在启用重排且
   *  RETRIEVAL_RESULTS_LIMIT > 0 时产出。 */
  retrievalResults?: SearchDataResponseItemType[];

  queryExtensionResult?: {
    calls?: ModelCallUsage[];
    llmModel: string;
    embeddingModel: string;
    requestId: string;
    seconds: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    usedUserOpenAIKey: boolean;
    embeddingCalled?: boolean;
    embeddingTokens: number;
    query: string;
  };
  imageCaptionResult?: {
    calls?: ModelCallUsage[];
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    requestIds: string[];
    seconds: number;
    usedUserOpenAIKey: boolean;
    queries: string[];
  };
};

export type DefaultSearchDatasetDataProps = Omit<SearchDatasetDataProps, 'reRankQuery'> & {
  [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]?: boolean;
  [NodeInputKeyEnum.datasetSearchExtensionModel]?: LLMModelDataType;
  [NodeInputKeyEnum.datasetSearchExtensionBg]?: string;
  userKey?: OpenaiAccountType;
};
