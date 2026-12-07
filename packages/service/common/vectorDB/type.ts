import z from 'zod';
import type { ClientSession } from '../mongo';
import { DatasetVectorSearchDataSchema } from '@fastgpt/global/core/dataset/vectorData/type';
import {
  HNSW_EF_SEARCH_MIN,
  HNSW_EF_SEARCH_MAX
} from '@fastgpt/global/core/dataset/vectorData/constants';
import { IntSchema } from '@fastgpt/global/common/zod';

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

/** 业务删除入参：按 id 或 idList 删除时，必须提供知识库上下文以失效计数缓存。 */
export const DelDatasetVectorCtrlPropsSchema = z.union([
  z.object({
    teamId: z.string(),
    id: z.string(),
    // 仅用于删除后的知识库缓存失效，不参与删除范围。
    datasetId: z.string(),
    retry: z.number().optional()
  }),
  z.object({
    teamId: z.string(),
    datasetIds: z.array(z.string()),
    collectionIds: z.array(z.string()).optional(),
    retry: z.number().optional()
  }),
  z.object({
    teamId: z.string(),
    idList: z.array(z.string()),
    datasetId: z.string(),
    retry: z.number().optional()
  })
]);
export type DelDatasetVectorCtrlPropsType = z.infer<typeof DelDatasetVectorCtrlPropsSchema>;

/** 向量适配器只接收物理删除参数，缓存失效用的单库上下文由控制层剥离。 */
export const DeleteVectorControllerPropsSchema = z.union([
  DelDatasetVectorCtrlPropsSchema.options[0].omit({ datasetId: true }),
  DelDatasetVectorCtrlPropsSchema.options[1],
  DelDatasetVectorCtrlPropsSchema.options[2].omit({ datasetId: true })
]);
export type DeleteVectorControllerPropsType = z.infer<typeof DeleteVectorControllerPropsSchema>;

/** 刷新待替换向量的清理扫描时间；已不存在的向量无需补建。 */
export const RefreshVectorCreateTimePropsSchema = z.object({
  teamId: z.string(),
  idList: z.array(z.string())
});
export type RefreshVectorCreateTimeProps = z.infer<typeof RefreshVectorCreateTimePropsSchema>;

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

// Get vector data by time response schema
export const GetVectorDataByTimeResponseSchema = z.array(
  z.object({
    id: z.string(),
    teamId: z.string(),
    datasetId: z.string()
  })
);
export type GetVectorDataByTimeResponseType = z.infer<typeof GetVectorDataByTimeResponseSchema>;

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
export interface VectorControllerType {
  /**
   * Initialize vector database (create tables, indexes, etc.).
   * Returning `false` signals a degraded initialization failure so callers skip follow-up index preparation.
   */
  init(): Promise<boolean | void>;

  /**
   * Insert vectors into the database
   */
  insert(props: InsertVectorControllerPropsType): Promise<InsertVectorResponseType>;

  /**
   * Delete vectors from the database
   */
  delete(props: DeleteVectorControllerPropsType): Promise<void>;

  /** 保留原向量内容，只刷新 createTime，使替换后的孤儿向量能重新进入 cron 扫描窗口。 */
  refreshCreateTime(props: RefreshVectorCreateTimeProps): Promise<void>;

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
   * Get vector data by time range
   */
  getVectorDataByTime(start: Date, end: Date): Promise<GetVectorDataByTimeResponseType>;

  /**
   * Get vector count by filters
   */
  getVectorCount(props: GetVectorCountPropsType): Promise<number>;
}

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

export type FullTextWriteProps = {
  dataId: string;
  teamId: string;
  datasetId: string;
  collectionId: string;
  fullText: string;
};

/**
 * 旧 Mongo 全文集合（dataset_data_texts）兼容存储接口。
 * 仅在非 Milvus 且开启 TMP_MIGRATE_FULL_TEXT 兼容窗口时执行写删，并供 fullTextRecall 兼容读取；
 * 原生全文检索统一经 VectorControllerType.fullTextRecall -> searchVectorFullTextDocs 执行，不经过本接口。
 */
export interface FullTextStore {
  search(props: FullTextSearchProps): Promise<FullTextSearchItem[]>;
  write(props: FullTextWriteProps[], session?: ClientSession): Promise<void>;
  deleteByDataId(dataId: string, session?: ClientSession): Promise<void>;
  deleteByDatasetIds(
    props: { teamId: string; datasetIds: string[] },
    session?: ClientSession
  ): Promise<void>;
  deleteByCollectionIds(
    props: { teamId: string; datasetIds: string[]; collectionIds: string[] },
    session?: ClientSession
  ): Promise<void>;
}
