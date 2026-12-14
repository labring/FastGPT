import z from 'zod';
import { DatasetVectorSearchDataSchema } from '@fastgpt/global/core/dataset/vectorData/type';
import {
  HNSW_EF_SEARCH_MIN,
  HNSW_EF_SEARCH_MAX
} from '@fastgpt/global/core/dataset/vectorData/constants';
import { IntSchema } from '@fastgpt/global/common/zod';

/** 已向存储发出不可幂等的请求，无法确认完整回执时只允许显式恢复。 */
export class VectorInsertOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super('Vector insert outcome unknown', { cause });
    this.name = 'VectorInsertOutcomeUnknownError';
  }
}

/** SQL 与 Milvus 主键必须是正整数的规范十进制表示，避免隐式转换命中别的行。 */
export const assertNumericVectorIds = (ids: readonly string[]) => {
  if (
    !ids.length ||
    ids.some(
      (id) =>
        typeof id !== 'string' ||
        !/^[1-9]\d{0,18}$/.test(id) ||
        BigInt(id) > BigInt('9223372036854775807')
    )
  )
    throw new Error('Invalid numeric vector ID');
};

// Embedding recall item schema
export const EmbeddingRecallItemSchema = z.object({
  id: z.string(),
  collectionId: z.string(),
  score: z.number()
});
export type EmbeddingRecallItemType = z.infer<typeof EmbeddingRecallItemSchema>;

// Insert vector props schema
export const InsertVectorControllerPropsSchema = z.object({
  teamId: z.string(),
  datasetId: z.string(),
  collectionId: z.string(),
  vectors: z.array(z.array(z.number())),
  // 全文原文与 vectors 一一对应；Milvus 写入 text 字段，SQL provider 写库前经外置分析器切词后写入全文列。
  texts: z.array(z.string()).optional()
});
export type InsertVectorControllerPropsType = z.infer<typeof InsertVectorControllerPropsSchema>;

// Insert vector response schema
export const InsertVectorResponseSchema = z.object({
  insertIds: z.array(z.string())
});
export type InsertVectorResponseType = z.infer<typeof InsertVectorResponseSchema>;

/* 清理任务的完整归属不能被宽松的联合分支剥离。其余分支供存储工具直接调用。 */
export const DeleteVectorControllerPropsSchema = z.union([
  z.strictObject({
    teamId: z.string().min(1),
    datasetId: z.string().min(1),
    collectionId: z.string().min(1),
    idList: z.array(z.string().min(1)).min(1)
  }),
  z.strictObject({ teamId: z.string(), id: z.string() }),
  z.strictObject({
    teamId: z.string(),
    datasetIds: z.array(z.string()),
    collectionIds: z.array(z.string()).optional()
  }),
  z.strictObject({ teamId: z.string(), idList: z.array(z.string()) })
]);
export type DeleteVectorControllerPropsType = z.infer<typeof DeleteVectorControllerPropsSchema>;

export type VectorCollectionScope = { teamId: string; datasetId: string; collectionId: string };

/** 仅投影物理主键和归属。按 ID 核验引用，或按主键遍历指定时间之前的存量。 */
export type VectorRow = VectorCollectionScope & { id: string };
export type VectorRowQuery = { ids: string[] } | { after?: string; limit: number; before: Date };

// Embedding recall props schema
export const EmbeddingRecallCtrlPropsSchema = z.object({
  teamId: z.string(),
  datasetIds: z.array(z.string()),
  datasetVectorData: z.array(DatasetVectorSearchDataSchema).optional(),
  vector: z.array(z.number()),
  limit: z.number(),
  hnswEfSearch: IntSchema.min(HNSW_EF_SEARCH_MIN).max(HNSW_EF_SEARCH_MAX).meta({
    description: '本次 HNSW 搜索宽度，由召回入口统一限制在 100～1000 后传入'
  }),
  forbidCollectionIdList: z.array(z.string()),
  filterCollectionIdList: z.array(z.string()).optional(),
  retry: z.number().optional()
});
export type EmbeddingRecallCtrlPropsType = z.infer<typeof EmbeddingRecallCtrlPropsSchema>;

// Embedding recall response schema
export const EmbeddingRecallResponseSchema = z.object({
  results: z.array(EmbeddingRecallItemSchema)
});
export type EmbeddingRecallResponseType = z.infer<typeof EmbeddingRecallResponseSchema>;

// Get vector count props schema
export const GetVectorCountPropsSchema = z.object({
  teamId: z.string().optional(),
  datasetId: z.string().optional(),
  collectionId: z.string().optional()
});
export type GetVectorCountPropsType = z.infer<typeof GetVectorCountPropsSchema>;

/** 业务层注入统计完成通知，向量适配层不依赖队列或知识库 Mongo 模型。 */
export type VectorStoreHooks = {
  onDatasetCounted?: (data: { teamId: string; datasetId: string; rows: number }) => Promise<void>;
};

// ==================== Vector Controller Interface ====================
export type VectorControllerType = {
  /**
   * Initialize vector database (create tables, indexes, etc.).
   * Returning `false` signals a degraded initialization failure so callers skip follow-up index preparation.
   */
  init(): Promise<boolean | void>;

  /** 业务写入在准备完成、首条写请求发出前等待登记，每批仅一次。独立探测可省略。 */
  insert(
    props: InsertVectorControllerPropsType,
    beforeInsert?: () => Promise<void>
  ): Promise<InsertVectorResponseType>;

  /**
   * Delete vectors from the database
   */
  delete(props: DeleteVectorControllerPropsType): Promise<void>;

  listVectorRows(props: VectorRowQuery): Promise<VectorRow[]>;

  /** 按物理主键续查单个集合，仅用于超时写入恢复。 */
  listVectorIds(
    props: VectorCollectionScope & { after?: string; limit: number }
  ): Promise<string[]>;

  /**
   * Embedding recall/search vectors
   */
  embRecall(props: EmbeddingRecallCtrlPropsType): Promise<EmbeddingRecallResponseType>;

  /**
   * Full-text recall/search within the vector store, returning vector-row IDs and scores.
   * Ownership verification and chunk deduplication are handled uniformly by the business recall layer.
   */
  fullTextRecall(props: FullTextSearchProps): Promise<FullTextRecallResponseType>;

  /**
   * Get vector count by filters
   */
  getVectorCount(props: GetVectorCountPropsType): Promise<number>;
};

// ==================== 全文检索共享类型 ====================
export type FullTextSearchProps = {
  teamId: string;
  datasetIds: string[];
  query: string;
  limit: number;
  forbidCollectionIdList: string[];
  filterCollectionIdList?: string[];
};

export type FullTextRecallResponseType = EmbeddingRecallResponseType;

export type FullTextSearchItem = {
  dataId: string; // dataset_datas._id，原生全文命中按有效向量引用反查为业务 ID
  collectionId: string;
  score: number;
};
